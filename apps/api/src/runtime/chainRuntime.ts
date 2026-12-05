/**
 * One runtime per chain (ARCHITECTURE §6): FeedManager → quotes → findOpportunities → History →
 * features → RidgeSignal (trained online on realised outcomes) → gate → PaperEngine → typed events.
 * `tick(now)` is public so tests drive it deterministically with an injected Clock.
 */
import {
  DEFAULT_MAX_QUOTE_AGE_MS,
  History,
  PaperEngine,
  RidgeSignal,
  buildDigest,
  computeFeatures,
  createRng,
  findOpportunities,
  gate,
  pairKey,
  parsePaperConfig,
  realizeExecution,
  referenceMid,
  type Chain,
  type FeatureVector,
  type FeedStatus,
  type GateDecision,
  type MarketDigest,
  type MarketSnapshot,
  type Opportunity,
  type OpportunitySnapshot,
  type PaperConfig,
  type PaperSettings,
  type PaperState,
  type PaperTrade,
  type SignalsWire,
  type VenueQuote,
} from '@arb/core';
import {
  createEmitter,
  errorMessage,
  noopLogger,
  systemClock,
  type Clock,
  type DataSource,
  type FeedManager,
  type HistoryRecorder,
  type Logger,
  type TimerHandle,
  type TypedEmitter,
} from '@arb/feeds';
import type { StrategyConfig } from '../config.js';
import type { PatternRegistry } from './patternRegistry.js';

export interface OpportunityView {
  opportunity: Opportunity;
  /** Null when the pair had no features yet (first sample) or ranked below the evaluated set. */
  gate: GateDecision | null;
}

export interface TickResult {
  chain: Chain;
  ts: number;
  quotes: VenueQuote[];
  opportunities: OpportunityView[];
  statuses: FeedStatus[];
  dataSource: DataSource;
  trades: PaperTrade[];
}

export interface ChainRuntimeEvents {
  tick: TickResult;
  trade: PaperTrade;
  paper_state: PaperState;
  feed_status: FeedStatus[];
  signals: SignalsWire;
}

export interface ChainRuntimeOptions {
  chain: Chain;
  feeds: FeedManager;
  patterns: PatternRegistry;
  strategy: StrategyConfig;
  historyLen: number;
  /** Seed of the paper engine's fill-failure PRNG. */
  seed: number;
  tickIntervalMs: number;
  clock?: Clock;
  logger?: Logger;
  recorder?: HistoryRecorder | null;
  /** Realised snapshots kept for pattern scoring and the digest (bounded memory). */
  maxSnapshots?: number;
  rescoreEveryTicks?: number;
  paperStateEveryTicks?: number;
  signalsEveryTicks?: number;
  equityEveryTicks?: number;
  /** Opportunities above this net bps become regression training samples once realised. */
  trainMinNetBps?: number;
  maxTrainPerTick?: number;
  /** Features and a gate decision are always computed for at least the top N opportunities. */
  gateTopN?: number;
  digestWindow?: number;
}

interface TrainingCandidate {
  opp: Opportunity;
  features: FeatureVector;
  key: string;
}

export const DEFAULT_MAX_SNAPSHOTS = 5_000;
export const DEFAULT_RESCORE_EVERY_TICKS = 30;
export const DEFAULT_PAPER_STATE_EVERY_TICKS = 10;
export const DEFAULT_SIGNALS_EVERY_TICKS = 30;
export const DEFAULT_EQUITY_EVERY_TICKS = 60;
export const DEFAULT_TRAIN_MIN_NET_BPS = -10;
export const DEFAULT_MAX_TRAIN_PER_TICK = 8;
export const DEFAULT_GATE_TOP_N = 12;
export const DEFAULT_DIGEST_WINDOW = 3_600;
/** Training candidates older than this without a realisation are dropped (a leg vanished). */
const TRAINING_MAX_AGE_MS = 10 * 60_000;

export class ChainRuntime {
  readonly chain: Chain;
  readonly history: History;
  readonly signal: RidgeSignal;
  readonly engine: PaperEngine;
  readonly paperConfig: PaperConfig;
  readonly strategy: StrategyConfig;
  private readonly feeds: FeedManager;
  private readonly patterns: PatternRegistry;
  private readonly clock: Clock;
  private readonly logger: Logger;
  private readonly recorder: HistoryRecorder | null;
  private readonly emitter: TypedEmitter<ChainRuntimeEvents>;
  private readonly tickIntervalMs: number;
  private readonly maxSnapshots: number;
  private readonly rescoreEvery: number;
  private readonly paperStateEvery: number;
  private readonly signalsEvery: number;
  private readonly equityEvery: number;
  private readonly trainMinNetBps: number;
  private readonly maxTrainPerTick: number;
  private readonly gateTopN: number;
  private readonly digestWindow: number;
  private timer: TimerHandle | null = null;
  private ticks = 0;
  private lastTs = Number.NEGATIVE_INFINITY;
  private lastOkAt: number | null = null;
  private training: TrainingCandidate[] = [];
  private snapshotsRing: OpportunitySnapshot[] = [];
  private readonly lastOppTs = new Map<string, number>();
  private lastQuotes: VenueQuote[] = [];
  private lastOpps: OpportunityView[] = [];
  private lastStatusKey = '';
  private lastPredBps: number | null = null;
  private lastFits = 0;
  private lastSignalSize = 0;

  constructor(options: ChainRuntimeOptions) {
    this.chain = options.chain;
    this.feeds = options.feeds;
    this.patterns = options.patterns;
    this.strategy = options.strategy;
    this.clock = options.clock ?? systemClock;
    this.logger = options.logger ?? noopLogger;
    this.recorder = options.recorder ?? null;
    this.tickIntervalMs = options.tickIntervalMs;
    if (!(this.tickIntervalMs > 0)) throw new RangeError('tickIntervalMs must be > 0');
    this.maxSnapshots = options.maxSnapshots ?? DEFAULT_MAX_SNAPSHOTS;
    this.rescoreEvery = options.rescoreEveryTicks ?? DEFAULT_RESCORE_EVERY_TICKS;
    this.paperStateEvery = options.paperStateEveryTicks ?? DEFAULT_PAPER_STATE_EVERY_TICKS;
    this.signalsEvery = options.signalsEveryTicks ?? DEFAULT_SIGNALS_EVERY_TICKS;
    this.equityEvery = options.equityEveryTicks ?? DEFAULT_EQUITY_EVERY_TICKS;
    this.trainMinNetBps = options.trainMinNetBps ?? DEFAULT_TRAIN_MIN_NET_BPS;
    this.maxTrainPerTick = options.maxTrainPerTick ?? DEFAULT_MAX_TRAIN_PER_TICK;
    this.gateTopN = options.gateTopN ?? DEFAULT_GATE_TOP_N;
    this.digestWindow = options.digestWindow ?? DEFAULT_DIGEST_WINDOW;
    this.history = new History(this.chain, options.historyLen);
    this.signal = new RidgeSignal();
    this.paperConfig = parsePaperConfig({
      notionalUsd: options.strategy.notionalUsd,
      minNetBps: options.strategy.minNetBps,
      autoTrade: options.strategy.autoTrade,
      seedQuoteUsd: options.strategy.seedQuoteUsd,
      seedBaseUsd: options.strategy.seedBaseUsd,
    });
    this.engine = new PaperEngine(this.paperConfig, createRng(options.seed), this.chain);
    this.emitter = createEmitter<ChainRuntimeEvents>(this.logger);
  }

  on<K extends keyof ChainRuntimeEvents>(
    event: K,
    listener: (payload: ChainRuntimeEvents[K]) => void,
  ): () => void {
    return this.emitter.on(event, listener);
  }

  get tickCount(): number {
    return this.ticks;
  }

  get isRunning(): boolean {
    return this.timer !== null;
  }

  /**
   * Clock time at which the last tick ran to completion, or null before the first one. A tick that
   * throws does not move it, which is what `/api/health` uses to tell a stuck loop from a live one.
   */
  get lastTickCompletedAt(): number | null {
    return this.lastOkAt;
  }

  get latencyMs(): number {
    return this.paperConfig.chains[this.chain].latencyMs;
  }

  /** Arms the tick timer on the injected clock; the first tick runs at the first interval. */
  start(): void {
    if (this.timer !== null) return;
    this.timer = this.clock.setInterval(() => {
      this.safeTick();
    }, this.tickIntervalMs);
  }

  stop(): void {
    if (this.timer === null) return;
    this.clock.clearInterval(this.timer);
    this.timer = null;
  }

  private safeTick(): void {
    try {
      this.tick(this.clock.now());
    } catch (error) {
      this.logger.error({ chain: this.chain, err: errorMessage(error) }, 'tick failed');
    }
  }

  /** One orchestrator cycle at `now` (non-decreasing; an earlier `now` is clamped). */
  tick(nowInput: number): TickResult {
    const now = Number.isFinite(nowInput) ? Math.max(nowInput, this.lastTs) : this.clock.now();
    const feed = this.feeds.snapshot();
    const quotes = feed.quotes.filter((q) => q.chain === this.chain);
    let trades: PaperTrade[] = [];
    let views: OpportunityView[] = [];
    let settings: PaperSettings = this.engine.settings();

    if (quotes.length > 0) {
      const market: MarketSnapshot = { chain: this.chain, ts: now, quotes };
      if (feed.fees !== null) market.networkFee = feed.fees;
      this.history.push(market);
      if (this.recorder !== null) {
        // Failures are logged by the recorder itself; a rejected append must not break the tick.
        this.recorder.append(market).catch(() => undefined);
      }
      const mid = referenceMid(quotes);
      if (mid !== null) this.engine.observeMid(mid, now);
      trades = this.engine.settle(now, this.history);
      for (const trade of trades) {
        this.logger.info(
          {
            chain: this.chain,
            id: trade.id,
            pair: trade.pairKey,
            status: trade.status,
            expectedNetUsd: trade.expectedNetUsd,
            realizedNetUsd: trade.realizedNetUsd,
            lrPredBps: trade.gate.lrPredBps,
            patternIds: trade.gate.patternIds,
          },
          'paper trade settled',
        );
        this.emitter.emit('trade', trade);
      }
      this.realizeTraining(now);
      settings = this.engine.settings();
      const opps = findOpportunities(quotes, {
        notionalUsd: settings.notionalUsd,
        rebalanceCostBps: this.paperConfig.rebalanceCostBps,
        maxQuoteAgeMs: DEFAULT_MAX_QUOTE_AGE_MS[this.chain],
        now,
      });
      views = this.evaluate(opps, now, settings);
    }

    this.ticks += 1;
    this.lastTs = now;
    this.lastQuotes = quotes;
    this.lastOpps = views;

    // "On change" means health/source/message, not `lastTs` (which advances with every quote).
    const statusKey = feed.statuses
      .map((s) => `${s.id}|${s.health}|${s.source}|${s.message ?? ''}`)
      .join(';');
    if (statusKey !== this.lastStatusKey) {
      this.lastStatusKey = statusKey;
      this.emitter.emit('feed_status', feed.statuses);
    }
    if (this.ticks % this.rescoreEvery === 0 && this.snapshotsRing.length > 0) {
      this.patterns.score(
        this.chain,
        this.snapshotsRing,
        { chain: this.paperConfig.chains[this.chain] },
        settings.notionalUsd,
      );
    }
    if (this.ticks % this.equityEvery === 0) this.engine.snapshotEquity(now);
    if (trades.length > 0 || this.ticks % this.paperStateEvery === 0) {
      this.emitter.emit('paper_state', this.engine.state());
    }
    const fits = this.signal.fits;
    const periodic =
      this.ticks % this.signalsEvery === 0 && this.signal.size !== this.lastSignalSize;
    if (fits !== this.lastFits || periodic) {
      this.lastFits = fits;
      this.lastSignalSize = this.signal.size;
      this.emitter.emit('signals', this.signals());
    }

    const result: TickResult = {
      chain: this.chain,
      ts: now,
      quotes,
      opportunities: views,
      statuses: feed.statuses,
      dataSource: feed.dataSource,
      trades,
    };
    this.emitter.emit('tick', result);
    // Wall time, not `now`: callers may pass any timestamp, liveness is about when this ran.
    this.lastOkAt = this.clock.now();
    return result;
  }

  // ---- read model ----

  quotes(): VenueQuote[] {
    return this.lastQuotes.length > 0 ? [...this.lastQuotes] : this.feeds.snapshot().quotes;
  }

  opportunities(): OpportunityView[] {
    return [...this.lastOpps];
  }

  feedStatuses(): FeedStatus[] {
    return this.feeds.snapshot().statuses;
  }

  dataSource(): DataSource {
    return this.feeds.snapshot().dataSource;
  }

  paperState(): PaperState {
    return this.engine.state();
  }

  trades(limit?: number): PaperTrade[] {
    return this.engine.trades(limit);
  }

  updateSettings(patch: Partial<PaperSettings>): PaperSettings {
    const settings = this.engine.updateSettings(patch);
    this.logger.info({ chain: this.chain, ...settings }, 'paper settings updated');
    this.emitter.emit('paper_state', this.engine.state());
    return settings;
  }

  /**
   * Clears the ledger and, when a reference mid has already been observed, re-seeds the balances at
   * it straight away. Without that the response (and the `paper_state` broadcast) would show zero
   * balances and $0.00 equity until the next tick observes a mid.
   */
  resetPaper(): PaperState {
    const mid = this.engine.state().markMidUsd;
    this.engine.reset();
    if (mid !== null) this.engine.observeMid(mid, this.lastTs);
    this.logger.warn({ chain: this.chain }, 'paper ledger reset');
    const state = this.engine.state();
    this.emitter.emit('paper_state', state);
    return state;
  }

  signals(): SignalsWire {
    return {
      chain: this.chain,
      coefficients: this.signal.coefficients(),
      intercept: this.signal.intercept(),
      metrics: this.signal.metrics(),
      lastPredBps: this.lastPredBps,
      samples: this.signal.size,
      lambda: this.signal.options.lambda,
      refitEvery: this.signal.options.refitEvery,
      window: this.signal.options.window,
    };
  }

  /** Realised OpportunitySnapshots (bounded), what patterns are scored on. */
  snapshots(): readonly OpportunitySnapshot[] {
    return this.snapshotsRing;
  }

  /** Numbers-and-enums digest for the LLM miner (core `buildDigest`). */
  digest(): MarketDigest {
    const settings = this.engine.settings();
    const coefficients = this.signal.coefficients();
    const intercept = this.signal.intercept();
    return buildDigest({
      chain: this.chain,
      history: this.history,
      trades: this.engine.trades(),
      signal:
        coefficients === null || intercept === null
          ? null
          : { coefficients, intercept, metrics: this.signal.metrics() },
      window: Math.max(1, Math.min(this.history.size, this.digestWindow)),
      notionalUsd: settings.notionalUsd,
      rebalanceCostBps: this.paperConfig.rebalanceCostBps,
      minNetBps: settings.minNetBps,
    });
  }

  // ---- internals ----

  private evaluate(opps: Opportunity[], now: number, settings: PaperSettings): OpportunityView[] {
    const activeRules = this.patterns.active(this.chain);
    const views: OpportunityView[] = [];
    let trained = 0;
    opps.forEach((opp, index) => {
      const key = pairKey(opp.buyVenue, opp.sellVenue);
      const worthEvaluating = opp.netBps > this.trainMinNetBps || index < this.gateTopN;
      if (!worthEvaluating) {
        views.push({ opportunity: opp, gate: null });
        return;
      }
      let features: FeatureVector | null = null;
      try {
        features = computeFeatures(this.history, key, now, {
          notionalUsd: settings.notionalUsd,
          rebalanceCostBps: this.paperConfig.rebalanceCostBps,
          lrPredBps: null,
          lastOppTs: this.lastOppTs.get(key) ?? null,
        });
      } catch (error) {
        this.logger.warn(
          { chain: this.chain, pair: key, err: errorMessage(error) },
          'features failed',
        );
      }
      if (features === null) {
        views.push({ opportunity: opp, gate: null });
        return;
      }
      const lrPredBps = this.signal.predict(features);
      features.lr_pred_bps = lrPredBps ?? 0;
      if (index === 0) this.lastPredBps = lrPredBps;
      if (opp.netBps > 0) this.lastOppTs.set(key, now);
      if (opp.netBps > this.trainMinNetBps && trained < this.maxTrainPerTick) {
        this.training.push({ opp, features, key });
        trained += 1;
      }
      const decision = gate(opp, features, {
        mode: this.strategy.gateMode,
        lrPredBps,
        lrThresholdBps: this.strategy.lrThresholdBps,
        activeRules,
      });
      if (opp.netBps > settings.minNetBps) {
        const result = this.engine.consider(opp, decision, now);
        this.logger.debug(
          { chain: this.chain, pair: key, netBps: opp.netBps, result, pass: decision.pass },
          'opportunity considered',
        );
      }
      views.push({ opportunity: opp, gate: decision });
    });
    return views;
  }

  /** Scores pending training candidates whose re-pricing is now observable. */
  private realizeTraining(now: number): void {
    const latencyMs = this.latencyMs;
    const pending: TrainingCandidate[] = [];
    for (const candidate of this.training) {
      const outcome = realizeExecution(this.history, candidate.opp, latencyMs);
      if (outcome === null) {
        if (now - candidate.opp.ts <= TRAINING_MAX_AGE_MS) pending.push(candidate);
        continue;
      }
      try {
        this.signal.addSample(candidate.features, outcome.realizedNetBps);
      } catch (error) {
        this.logger.warn({ chain: this.chain, err: errorMessage(error) }, 'sample rejected');
        continue;
      }
      const opp = candidate.opp;
      this.pushSnapshot({
        chain: this.chain,
        pairKey: candidate.key,
        buyVenue: opp.buyVenue,
        sellVenue: opp.sellVenue,
        ts: opp.ts,
        notionalUsd: opp.notionalUsd,
        netBps: opp.netBps,
        networkFeeBps:
          ((opp.fees.buyNetworkFeeUsd + opp.fees.sellNetworkFeeUsd) / opp.notionalUsd) * 10_000,
        executionClass: opp.executionClass,
        features: candidate.features,
        realizedNetBps: outcome.realizedNetBps,
      });
    }
    this.training = pending;
  }

  private pushSnapshot(snapshot: OpportunitySnapshot): void {
    this.snapshotsRing.push(snapshot);
    if (this.snapshotsRing.length > this.maxSnapshots) {
      this.snapshotsRing = this.snapshotsRing.slice(this.snapshotsRing.length - this.maxSnapshots);
    }
  }
}
