/**
 * Owns both ChainRuntimes, the active chain (a view selector: both chains always run), the pattern
 * registry and, in dev/beta only, the LLM miner. `@arb/llm` is loaded with a dynamic import that is
 * never reached when `config.llmEnabled` is false, so prod never evaluates the package.
 */
import {
  CHAINS,
  seedFromString,
  type Chain,
  type HealthWire,
  type ModelsWire,
  type PatternWire,
} from '@arb/core';
import {
  HistoryRecorder,
  createEmitter,
  createFeedManager,
  createSharedCexFeeds,
  errorMessage,
  systemClock,
  type Clock,
  type DataSource,
  type FeedManager,
  type Logger,
  type RandomFn,
  type RegistryDeps,
  type SharedCexFeeds,
  type TimerHandle,
  type TypedEmitter,
} from '@arb/feeds';
import type * as LlmNamespace from '@arb/llm';
import { API_VERSION, ConfigError, type AppConfig, type LlmStatusWire } from '../config.js';
import { HttpError } from '../errors.js';
import { ChainRuntime, type TickResult } from './chainRuntime.js';
import { createHistoryRetention, type HistoryRetention } from './historyRetention.js';
import { createLlmSpendStore, llmSpendFile } from './llmSpendStore.js';
import { PatternRegistry, patternToWire } from './patternRegistry.js';
import type { MineResponse } from './mineResponse.js';

/** Type-only view of the package: erased at compile time, so nothing is loaded by this line. */
export type LlmModule = typeof LlmNamespace;
export type LlmLoader = () => Promise<LlmModule>;

/** The only place the package name appears as an import; replaced by a spy in tests. */
export const defaultLlmLoader: LlmLoader = () => import('@arb/llm');

type Miner = ReturnType<LlmModule['createMiner']>;

export interface OrchestratorDeps {
  logger: Logger;
  clock?: Clock;
  random?: RandomFn;
  loadLlm?: LlmLoader;
  /** Injected transports for live feeds (tests use fakes; this sandbox has no network). */
  feedDeps?: Omit<RegistryDeps, 'logger' | 'clock' | 'random' | 'cex'>;
}

export interface OrchestratorEvents {
  chain_changed: { chain: Chain };
  patterns: { chain: Chain; patterns: PatternWire[] };
}

export const MAX_NOTES_CHARS = 500;

/** Aggregate feed source as the wire allows it: a replay is badged like simulated data (not live). */
export function wireDataSource(source: DataSource): 'live' | 'simulated' | 'mixed' | 'down' {
  return source === 'replay' ? 'simulated' : source;
}

/** A chain is stalled when it has not completed a tick for this long (ARCHITECTURE §6). */
export function tickStallAfterMs(tickIntervalMs: number): number {
  return Math.max(3 * tickIntervalMs, 5_000);
}

export class Orchestrator {
  readonly config: AppConfig;
  readonly patterns: PatternRegistry;
  readonly runtimes: Readonly<Record<Chain, ChainRuntime>>;
  readonly feeds: Readonly<Record<Chain, FeedManager>>;
  private readonly logger: Logger;
  private readonly clock: Clock;
  private readonly loadLlm: LlmLoader;
  private readonly recorder: HistoryRecorder | null;
  private readonly retention: HistoryRetention | null;
  private readonly emitter: TypedEmitter<OrchestratorEvents>;
  private readonly cex: SharedCexFeeds | undefined;
  private active: Chain;
  private llm: LlmModule | null = null;
  private miner: Miner | null = null;
  private selectedModel: string | null = null;
  private mineTimer: TimerHandle | null = null;
  private started = false;
  private stopping: Promise<void> | null = null;
  private startedAt = 0;
  private mineRuns = 0;

  constructor(config: AppConfig, deps: OrchestratorDeps) {
    this.config = config;
    this.logger = deps.logger;
    this.clock = deps.clock ?? systemClock;
    this.loadLlm = deps.loadLlm ?? defaultLlmLoader;
    this.active = config.activeChain;
    this.emitter = createEmitter<OrchestratorEvents>(this.logger);
    this.patterns = new PatternRegistry({
      minSamples: config.llm.minSamples,
      file: config.patternsFile,
      logger: this.logger,
    });
    this.patterns.on('change', (chain) => {
      this.emitter.emit('patterns', { chain, patterns: this.patterns.list(chain) });
    });
    this.recorder =
      config.historyDir === null
        ? null
        : new HistoryRecorder({
            dir: config.historyDir,
            root: config.dataDir,
            logger: this.logger,
          });
    this.retention =
      config.historyDir === null || config.historyRetentionDays === 0
        ? null
        : createHistoryRetention({
            dir: config.historyDir,
            retentionDays: config.historyRetentionDays,
            clock: this.clock,
            logger: this.logger,
          });

    const registryDeps: RegistryDeps = {
      ...(deps.feedDeps ?? {}),
      logger: this.logger,
      clock: this.clock,
      random: deps.random,
    };
    // One connection per exchange serves both chains (feeds README): create the shared feeds once.
    this.cex =
      config.feeds.mode === 'live' ? createSharedCexFeeds(config.feeds, registryDeps) : undefined;
    const feedDeps: RegistryDeps = { ...registryDeps, cex: this.cex };
    const seedBase = config.simSeed ?? Math.floor((deps.random ?? Math.random)() * 2 ** 32);
    const build = (chain: Chain): [FeedManager, ChainRuntime] => {
      const feeds = createFeedManager(chain, config.feeds, feedDeps);
      const runtime = new ChainRuntime({
        chain,
        feeds,
        patterns: this.patterns,
        strategy: config.strategy,
        historyLen: config.historyLen,
        seed: seedFromString(`${chain}#paper#${String(seedBase)}`),
        tickIntervalMs: config.tickIntervalMs,
        clock: this.clock,
        logger: this.logger,
        recorder: this.recorder,
      });
      return [feeds, runtime];
    };
    const [solanaFeeds, solana] = build('solana');
    const [ethereumFeeds, ethereum] = build('ethereum');
    this.feeds = { solana: solanaFeeds, ethereum: ethereumFeeds };
    this.runtimes = { solana, ethereum };
  }

  on<K extends keyof OrchestratorEvents>(
    event: K,
    listener: (payload: OrchestratorEvents[K]) => void,
  ): () => void {
    return this.emitter.on(event, listener);
  }

  get isStarted(): boolean {
    return this.started;
  }

  /** Whether `@arb/llm` was loaded into this process (always false in prod). */
  get llmLoaded(): boolean {
    return this.llm !== null;
  }

  get miningRuns(): number {
    return this.mineRuns;
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.startedAt = this.clock.now();
    await this.patterns.load();
    // Expired history goes before the first append; the next prune is at the UTC day rollover.
    if (this.retention !== null) await this.retention.start();
    if (this.config.llm.enabled) await this.startMiner();
    await Promise.all(CHAINS.map((chain) => this.feeds[chain].start()));
    for (const chain of CHAINS) this.runtimes[chain].start();
    // First cycle right away so the REST read model is populated before the first interval.
    this.tick(this.clock.now());
    const intervalMin = this.config.llm.mineIntervalMin;
    if (this.miner !== null && intervalMin > 0) {
      this.mineTimer = this.clock.setInterval(() => {
        void this.minePeriodic();
      }, intervalMin * 60_000);
      this.logger.info({ intervalMin }, 'periodic mining scheduled');
    }
    this.logger.info(
      { activeChain: this.active, llmLoaded: this.llm !== null },
      'orchestrator started',
    );
  }

  /**
   * Stops the timers and feeds, then waits for the recorder's queued appends and the pattern
   * registry's last save. Safe to call from several places at shutdown: concurrent callers share
   * one run and all of them resolve only once the state is flushed.
   */
  stop(): Promise<void> {
    if (this.stopping !== null) return this.stopping;
    if (!this.started) return Promise.resolve();
    this.started = false;
    this.stopping = this.stopNow().finally(() => {
      this.stopping = null;
    });
    return this.stopping;
  }

  private async stopNow(): Promise<void> {
    if (this.mineTimer !== null) {
      this.clock.clearInterval(this.mineTimer);
      this.mineTimer = null;
    }
    for (const chain of CHAINS) this.runtimes[chain].stop();
    // A feed that fails to stop must not keep the recorder and the registry from being flushed.
    const stopped = await Promise.allSettled(CHAINS.map((chain) => this.feeds[chain].stop()));
    stopped.forEach((result, index) => {
      if (result.status === 'rejected') {
        this.logger.warn(
          { chain: CHAINS[index], err: errorMessage(result.reason) },
          'feed manager did not stop cleanly',
        );
      }
    });
    if (this.retention !== null) await this.retention.stop();
    if (this.recorder !== null) await this.recorder.close();
    await this.patterns.flush();
    this.logger.info({}, 'orchestrator stopped');
  }

  /** Runs one cycle on both chains (tests drive this with an injected clock). */
  tick(now: number = this.clock.now()): Record<Chain, TickResult> {
    return {
      solana: this.runtimes.solana.tick(now),
      ethereum: this.runtimes.ethereum.tick(now),
    };
  }

  runtime(chain: Chain): ChainRuntime {
    return this.runtimes[chain];
  }

  activeChain(): Chain {
    return this.active;
  }

  setActiveChain(chain: Chain): Chain {
    if (chain !== this.active) {
      this.active = chain;
      this.logger.info({ chain }, 'active chain changed');
      this.emitter.emit('chain_changed', { chain });
    }
    return this.active;
  }

  llmStatus(): LlmStatusWire {
    const enabled = this.config.llm.enabled;
    return {
      enabled,
      provider: enabled ? this.config.llm.provider : 'off',
      selectedModel: enabled ? this.selectedModel : null,
      allowedModels: this.llm === null ? [] : [...this.llm.MODEL_IDS],
    };
  }

  /**
   * `ok` means started and every chain's tick loop is alive: once a chain has completed its first
   * tick, the next one must complete within `tickStallAfterMs`. ChainRuntime catches and logs tick
   * errors, so without this a loop that throws on every cycle would look healthy for ever.
   */
  health(): HealthWire {
    const now = this.clock.now();
    const stallAfterMs = tickStallAfterMs(this.config.tickIntervalMs);
    const ticking = CHAINS.every((chain) => {
      const last = this.runtimes[chain].lastTickCompletedAt;
      return last === null || now - last <= stallAfterMs;
    });
    return {
      ok: this.started && ticking,
      env: this.config.env,
      ts: now,
      uptimeSec: this.started ? Math.max(0, (now - this.startedAt) / 1000) : 0,
      version: API_VERSION,
      chains: {
        solana: this.chainHealth('solana'),
        ethereum: this.chainHealth('ethereum'),
      },
      llm: this.llmStatus(),
    };
  }

  /** GET /api/models (dev/beta); the route answers 403 in prod before calling this. */
  models(): ModelsWire {
    const llm = this.requireLlm();
    return {
      selected: this.selectedModel,
      allowed: llm
        .listModels()
        .map((m) => ({ id: m.id, label: m.label, default: m.id === llm.DEFAULT_MODEL })),
    };
  }

  selectModel(model: string): ModelsWire {
    const llm = this.requireLlm();
    if (!llm.isAllowedModel(model)) {
      throw new HttpError(400, 'unknown_model', `model '${model}' is not in the allow-list`);
    }
    this.selectedModel = model;
    this.logger.info({ model }, 'llm model selected');
    return this.models();
  }

  /** One mining run for `chain`: digest → miner → registry (scored, auto-activated if the bar is met). */
  async mine(chain: Chain, model?: string): Promise<MineResponse> {
    const llm = this.requireLlm();
    const miner = this.miner;
    if (miner === null) throw new HttpError(403, 'llm_disabled', 'the LLM miner is disabled');
    const runtime = this.runtimes[chain];
    const digest = runtime.digest();
    const requested = model ?? this.selectedModel ?? undefined;
    let result;
    try {
      result = await miner.mine(digest, requested === undefined ? {} : { model: requested });
    } catch (error) {
      throw this.mapLlmError(llm, error);
    }
    // The provider can answer long after `stop()` flushed the registry: drop the result then,
    // a save started now would not be awaited by anyone.
    if (!this.started) {
      throw new HttpError(503, 'shutting_down', 'the server is shutting down');
    }
    this.mineRuns += 1;
    const evaluated = result.rules.length + result.rejected.length + result.dropped;
    const entries = this.patterns.add(
      chain,
      result.rules,
      { provider: result.provider, model: result.model, minedAt: result.ts },
      evaluated,
    );
    this.patterns.score(
      chain,
      runtime.snapshots(),
      { chain: runtime.paperConfig.chains[chain] },
      runtime.engine.settings().notionalUsd,
    );
    const patterns = entries
      .map((e) => this.patterns.get(chain, e.rule.id))
      .filter((e) => e !== undefined)
      .map(patternToWire);
    const refusal =
      result.refused === null
        ? null
        : `${result.refused.category ?? 'refusal'}: ${result.refused.explanation ?? 'the model declined to propose rules'}`;
    return {
      runId: result.runId,
      chain,
      provider: result.provider,
      model: result.model,
      requestedModel: result.requestedModel,
      effort: result.effort,
      ts: result.ts,
      patterns,
      rejected: result.rejected.map((r) => ({ index: r.index, reason: r.reason })),
      dropped: result.dropped,
      refused: result.refused === null ? null : { ...result.refused },
      refusal,
      usage: { ...result.usage, costUsd: result.costUsd },
      costUsd: result.costUsd,
      spentTodayUsd: miner.spentTodayUsd(),
      remainingTodayUsd: miner.remainingTodayUsd(),
      trialsEvaluated: this.patterns.trialsEvaluated(chain),
      notes: result.notes.slice(0, MAX_NOTES_CHARS),
      servedByFallback: result.servedByFallback,
    };
  }

  // ---- internals ----

  private chainHealth(chain: Chain): HealthWire['chains'][Chain] {
    const runtime = this.runtimes[chain];
    return { source: wireDataSource(runtime.dataSource()), feeds: runtime.feedStatuses() };
  }

  private requireLlm(): LlmModule {
    if (this.llm === null) {
      throw new HttpError(403, 'llm_disabled', 'the LLM miner is disabled in this environment');
    }
    return this.llm;
  }

  private async startMiner(): Promise<void> {
    const cfg = this.config.llm;
    if (cfg.provider === 'off') return;
    const llm = await this.loadLlm();
    if (!llm.llmAllowedFor(this.config.env)) {
      throw new ConfigError([`APP_ENV: the LLM miner is not allowed in ${this.config.env}`]);
    }
    if (!llm.isAllowedModel(cfg.model)) {
      throw new ConfigError([
        `LLM_MODEL: '${cfg.model}' is not in the allow-list (${llm.MODEL_IDS.join(', ')})`,
      ]);
    }
    this.llm = llm;
    const spendFile = llmSpendFile(this.config.patternsFile, this.config.dataDir);
    const spendStore = spendFile === null ? null : createLlmSpendStore(spendFile, this.logger);
    this.miner = llm.createMiner(
      {
        provider: cfg.provider,
        model: cfg.model,
        effort: cfg.effort,
        dailyBudgetUsd: cfg.dailyBudgetUsd,
        apiKey: cfg.apiKey ?? undefined,
      },
      {
        logger: this.logger,
        clock: () => this.clock.now(),
        // Today's spend survives a restart: without this every boot handed out the daily budget again.
        initialSpend: spendStore?.load(),
        onSpend: spendStore === null ? undefined : (state) => spendStore.save(state),
      },
    );
    this.selectedModel = cfg.model;
    this.logger.info(
      {
        provider: cfg.provider,
        model: cfg.model,
        effort: cfg.effort,
        budgetUsd: cfg.dailyBudgetUsd,
      },
      'llm miner ready',
    );
  }

  private async minePeriodic(): Promise<void> {
    for (const chain of CHAINS) {
      if (!this.started) return;
      try {
        const res = await this.mine(chain);
        this.logger.info(
          { chain, runId: res.runId, patterns: res.patterns.length, costUsd: res.costUsd },
          'periodic mining run finished',
        );
      } catch (error) {
        this.logger.warn({ chain, err: errorMessage(error) }, 'periodic mining run failed');
      }
    }
  }

  private mapLlmError(llm: LlmModule, error: unknown): unknown {
    if (error instanceof llm.UnknownModelError) {
      return new HttpError(400, 'unknown_model', error.message);
    }
    if (error instanceof llm.BudgetExceededError) {
      return new HttpError(429, 'budget_exceeded', error.message);
    }
    if (error instanceof llm.MinerBusyError) {
      return new HttpError(409, 'mining_in_progress', error.message);
    }
    if (error instanceof llm.ProviderError) {
      return new HttpError(502, 'provider_error', error.message);
    }
    if (error instanceof llm.TruncatedOutputError || error instanceof llm.InvalidOutputError) {
      return new HttpError(502, 'invalid_model_output', error.message);
    }
    if (error instanceof llm.InvalidDigestError) {
      return new HttpError(500, 'invalid_digest', 'the market digest failed validation');
    }
    return error;
  }
}
