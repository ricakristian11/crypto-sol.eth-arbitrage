import {
  venuesForChain,
  type Chain,
  type FeedHealth,
  type FeedKind,
  type FeedStatus,
  type MarketSnapshot,
  type NetworkFeeState,
  type QuoteSource,
  type VenueQuote,
} from '@arb/core';
import { FeedConfigError, errorMessage } from './errors.js';
import { SimulatedAdapter } from './sim/simulatedAdapter.js';
import {
  noopLogger,
  systemClock,
  type AppEnv,
  type Clock,
  type FeedAdapter,
  type FeedFallback,
  type FeedMode,
  type FeedSink,
  type HealthThresholds,
  type Logger,
  type RandomFn,
  type TimerHandle,
} from './types.js';
import { createEmitter, type TypedEmitter } from './util/emitter.js';
import { medianNumber } from './util/numbers.js';
import { fullJitterDelayMs } from './util/retry.js';

/**
 * Aggregate data source of a chain. `replay` is added to the four values of ARCHITECTURE §7 so a
 * replayed file is never badged LIVE or SIMULATED.
 */
export const DATA_SOURCES = ['live', 'simulated', 'mixed', 'down', 'replay'] as const;
export type DataSource = (typeof DATA_SOURCES)[number];

export interface FeedSnapshot {
  chain: Chain;
  ts: number;
  /** Effective quote per venue: the live one when healthy, else the simulated substitute (dev/beta). */
  quotes: VenueQuote[];
  fees: NetworkFeeState | null;
  statuses: FeedStatus[];
  dataSource: DataSource;
}

export interface QuotesEvent {
  chain: Chain;
  ts: number;
  updated: VenueQuote;
  quotes: VenueQuote[];
}

export interface FeedManagerEvents {
  quotes: QuotesEvent;
  status: FeedStatus;
  fees: NetworkFeeState;
}

export interface FeedManagerOptions {
  env: AppEnv;
  mode: FeedMode;
  fallback: FeedFallback;
  /** Primary adapters for the mode (the registry builds them from FeedsConfig). */
  adapters: (chain: Chain) => readonly FeedAdapter[];
  /** Fallback source for dev/beta; defaults to a SimulatedAdapter on the manager's clock. */
  fallbackAdapter?: (chain: Chain) => FeedAdapter;
  /** A venue without an update for longer than this is `stale`. */
  staleAfterMs?: number;
  /** ... and `down` after this (default 4 × staleAfterMs). */
  downAfterMs?: number;
  /** Health re-evaluation period. */
  checkIntervalMs?: number;
  /** Grace period before a down live venue is substituted (fallback 'simulated' only). */
  fallbackAfterMs?: number;
  /** ENVIRONMENTS.md: prod rejects simulated data unless this explicit demo override is set. */
  allowSimulatedInProd?: boolean;
  simSeed?: number;
  logger?: Logger;
  clock?: Clock;
  random?: RandomFn;
}

export const DEFAULT_STALE_AFTER_MS = 5_000;
export const DEFAULT_CHECK_INTERVAL_MS = 1_000;
export const DEFAULT_FALLBACK_AFTER_MS = 10_000;
const RESTART_BASE_MS = 1_000;
const RESTART_CAP_MS = 30_000;

/**
 * A simulated quote moved to another price level: every price (and the network fee, which is a
 * native-token amount valued at that price) is multiplied by `scale`; bps figures, `ts` and the
 * `simulated` badge are untouched.
 */
function rescaleQuote(quote: VenueQuote, scale: number): VenueQuote {
  if (scale === 1) return quote;
  const scaled: VenueQuote = {
    ...quote,
    buyPrice: quote.buyPrice * scale,
    sellPrice: quote.sellPrice * scale,
    mid: quote.mid * scale,
    fee: { ...quote.fee, networkFeeUsd: quote.fee.networkFeeUsd * scale },
  };
  if (quote.bid !== undefined) scaled.bid = quote.bid * scale;
  if (quote.ask !== undefined) scaled.ask = quote.ask * scale;
  return scaled;
}

interface VenueState {
  venue: string;
  kind: FeedKind;
  adapterId: string;
  quote: VenueQuote | null;
  simulated: VenueQuote | null;
  health: FeedHealth;
  source: QuoteSource;
  lastTs: number | null;
  /** First time the venue was seen not live (for the fallback grace period). */
  unhealthySince: number | null;
}

interface AdapterState {
  adapter: FeedAdapter;
  down: boolean;
  message: string | undefined;
  restartTimer: TimerHandle | null;
  restarts: number;
  started: boolean;
  /** Pending `start()` (initial or restart); stop() awaits it so a late start cannot leak a socket. */
  starting: Promise<void> | null;
}

/**
 * Owns the adapters of one chain, tracks per-venue health from the age of the last update, keeps
 * the latest quote per venue and the latest network fee state, and applies the fallback policy of
 * docs/ENVIRONMENTS.md: dev/beta may substitute simulated quotes for down live venues (every such
 * quote is badged `simulated`); prod never substitutes and reports a down feed as down.
 */
export class FeedManager {
  readonly chain: Chain;
  readonly env: AppEnv;
  readonly mode: FeedMode;
  readonly fallback: FeedFallback;
  private readonly options: FeedManagerOptions;
  private readonly logger: Logger;
  private readonly clock: Clock;
  private readonly random: RandomFn;
  private readonly staleAfterMs: number;
  private readonly downAfterMs: number;
  private readonly emitter: TypedEmitter<FeedManagerEvents>;
  private readonly venues = new Map<string, VenueState>();
  private readonly adapters = new Map<string, AdapterState>();
  private fallbackAdapter: FeedAdapter | null = null;
  private fallbackRunning = false;
  private fallbackStarting: Promise<void> | null = null;
  private readonly fallbackAfterMs: number;
  private fees: NetworkFeeState | null = null;
  private checkTimer: TimerHandle | null = null;
  private running = false;

  constructor(chain: Chain, options: FeedManagerOptions) {
    this.chain = chain;
    this.options = options;
    this.env = options.env;
    this.mode = options.mode;
    this.fallback = options.fallback;
    this.logger = options.logger ?? noopLogger;
    this.clock = options.clock ?? systemClock;
    this.random = options.random ?? Math.random;
    this.staleAfterMs = options.staleAfterMs ?? DEFAULT_STALE_AFTER_MS;
    this.downAfterMs = options.downAfterMs ?? this.staleAfterMs * 4;
    this.fallbackAfterMs = options.fallbackAfterMs ?? DEFAULT_FALLBACK_AFTER_MS;
    if (this.staleAfterMs <= 0 || this.downAfterMs < this.staleAfterMs) {
      throw new FeedConfigError('staleAfterMs must be > 0 and ≤ downAfterMs');
    }
    if (this.env === 'prod' && this.fallback !== 'none') {
      throw new FeedConfigError('prod never substitutes data: FEEDS_FALLBACK must be none');
    }
    if (this.env === 'prod' && this.mode === 'simulated' && options.allowSimulatedInProd !== true) {
      throw new FeedConfigError(
        'FEEDS=simulated is rejected in prod without ALLOW_SIMULATED_IN_PROD',
      );
    }
    if (this.env === 'prod' && this.mode === 'replay' && options.allowSimulatedInProd !== true) {
      throw new FeedConfigError('FEEDS=replay is rejected in prod without ALLOW_SIMULATED_IN_PROD');
    }
    this.emitter = createEmitter<FeedManagerEvents>(this.logger);
    for (const venue of venuesForChain(chain)) {
      this.venues.set(venue.id, {
        venue: venue.id,
        kind: venue.kind,
        adapterId: '',
        quote: null,
        simulated: null,
        health: 'down',
        source: 'live',
        lastTs: null,
        unhealthySince: null,
      });
    }
  }

  on<K extends keyof FeedManagerEvents>(
    event: K,
    listener: (payload: FeedManagerEvents[K]) => void,
  ): () => void {
    return this.emitter.on(event, listener);
  }

  get isRunning(): boolean {
    return this.running;
  }

  get fallbackActive(): boolean {
    return this.fallbackRunning;
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    const adapters = this.options.adapters(this.chain);
    for (const adapter of adapters) {
      if (adapter.chain !== this.chain) {
        throw new FeedConfigError(
          `adapter ${adapter.id} is for chain ${adapter.chain}, not ${this.chain}`,
        );
      }
      this.adapters.set(adapter.id, {
        adapter,
        down: true,
        message: 'starting',
        restartTimer: null,
        restarts: 0,
        started: false,
        starting: null,
      });
      for (const venue of adapter.venues) {
        const state = this.venues.get(venue);
        if (state !== undefined) state.adapterId = adapter.id;
      }
    }
    await Promise.all([...this.adapters.values()].map((state) => this.startAdapter(state)));
    this.checkTimer = this.clock.setInterval(() => {
      this.check();
    }, this.options.checkIntervalMs ?? DEFAULT_CHECK_INTERVAL_MS);
    this.check();
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    if (this.checkTimer !== null) {
      this.clock.clearInterval(this.checkTimer);
      this.checkTimer = null;
    }
    const stops: Promise<void>[] = [];
    for (const state of this.adapters.values()) {
      if (state.restartTimer !== null) {
        this.clock.clearTimeout(state.restartTimer);
        state.restartTimer = null;
      }
      // A start still pending stops its own adapter once it resolves (running is false by then).
      if (state.starting !== null) stops.push(state.starting);
      else if (state.started) stops.push(this.safeStop(state.adapter));
    }
    if (this.fallbackStarting !== null) {
      stops.push(this.fallbackStarting);
    } else if (this.fallbackRunning && this.fallbackAdapter !== null) {
      stops.push(this.safeStop(this.fallbackAdapter));
    }
    this.fallbackRunning = false;
    await Promise.all(stops);
    this.adapters.clear();
  }

  latestQuote(venue: string): VenueQuote | null {
    const state = this.venues.get(venue);
    return state === undefined ? null : this.effectiveQuote(state);
  }

  latestFees(): NetworkFeeState | null {
    return this.fees;
  }

  snapshot(): FeedSnapshot {
    const now = this.clock.now();
    this.refreshHealth(now);
    const quotes: VenueQuote[] = [];
    const statuses: FeedStatus[] = [];
    for (const state of this.venues.values()) {
      const quote = this.effectiveQuote(state);
      if (quote !== null) quotes.push(quote);
      statuses.push(this.statusOf(state));
    }
    return {
      chain: this.chain,
      ts: now,
      quotes,
      fees: this.fees,
      statuses,
      dataSource: this.dataSource(),
    };
  }

  /** Core MarketSnapshot of the effective quotes (what the orchestrator and the recorder consume). */
  marketSnapshot(): MarketSnapshot {
    const snap = this.snapshot();
    const out: MarketSnapshot = { chain: snap.chain, ts: snap.ts, quotes: snap.quotes };
    if (snap.fees !== null) out.networkFee = snap.fees;
    return out;
  }

  // ---- adapters ----

  private sinkFor(adapter: FeedAdapter, fallback: boolean): FeedSink {
    return {
      onQuote: (quote) => {
        this.handleQuote(adapter, quote, fallback);
      },
      onStatus: (status) => {
        this.handleStatus(adapter, status, fallback);
      },
      onNetworkFee: (fee) => {
        this.handleFee(adapter, fee, fallback);
      },
    };
  }

  private startAdapter(state: AdapterState): Promise<void> {
    if (!this.running) return Promise.resolve();
    const pending: Promise<void> = this.runStart(state).finally(() => {
      if (state.starting === pending) state.starting = null;
    });
    state.starting = pending;
    return pending;
  }

  private async runStart(state: AdapterState): Promise<void> {
    try {
      await state.adapter.start(this.sinkFor(state.adapter, false));
    } catch (error) {
      if (!this.running) return;
      state.down = true;
      state.message = errorMessage(error);
      this.logger.error({ adapter: state.adapter.id, err: state.message }, 'adapter start failed');
      this.scheduleRestart(state);
      return;
    }
    state.restarts = 0;
    if (!this.running) {
      // stop() ran while start() was pending (e.g. a CEX region probe): release the sink and any
      // socket or poll loop the adapter opened, otherwise it would reconnect forever.
      await this.safeStop(state.adapter);
      return;
    }
    state.started = true;
  }

  private scheduleRestart(state: AdapterState): void {
    if (!this.running || state.restartTimer !== null) return;
    const delayMs = fullJitterDelayMs(state.restarts, RESTART_BASE_MS, RESTART_CAP_MS, this.random);
    state.restarts += 1;
    this.logger.info({ adapter: state.adapter.id, delayMs }, 'adapter restart scheduled');
    state.restartTimer = this.clock.setTimeout(() => {
      state.restartTimer = null;
      void this.startAdapter(state);
    }, delayMs);
  }

  private async safeStop(adapter: FeedAdapter): Promise<void> {
    try {
      await adapter.stop();
    } catch (error) {
      this.logger.warn({ adapter: adapter.id, err: errorMessage(error) }, 'adapter stop failed');
    }
  }

  private handleQuote(adapter: FeedAdapter, quote: VenueQuote, fallback: boolean): void {
    if (!this.running) return;
    if (quote.chain !== this.chain) return;
    const state = this.venues.get(quote.venue);
    if (state === undefined) {
      this.logger.warn(
        { adapter: adapter.id, venue: quote.venue },
        'quote for unknown venue dropped',
      );
      return;
    }
    if (fallback) {
      state.simulated = quote;
      // The raw health decides: `state.health` reads `live` once the venue is substituted, and
      // testing it would swallow every simulated update after the first.
      if (this.healthFor(state, this.clock.now()) !== 'down') return;
    } else {
      if (this.env === 'prod' && quote.source === 'simulated' && this.mode !== 'simulated') {
        this.logger.error(
          { adapter: adapter.id, venue: quote.venue },
          'simulated quote dropped in prod',
        );
        return;
      }
      state.quote = quote;
      state.lastTs = quote.ts;
      const adapterState = this.adapters.get(adapter.id);
      if (adapterState?.down === true) {
        adapterState.down = false;
        adapterState.message = undefined;
      }
    }
    this.refreshHealth(this.clock.now());
    const effective = this.effectiveQuote(state);
    if (effective === null) return;
    this.emitter.emit('quotes', {
      chain: this.chain,
      ts: this.clock.now(),
      updated: effective,
      quotes: this.effectiveQuotes(),
    });
  }

  private handleStatus(adapter: FeedAdapter, status: FeedStatus, fallback: boolean): void {
    if (!this.running || fallback) return;
    const state = this.adapters.get(adapter.id);
    if (state === undefined) return;
    const wasDown = state.down;
    state.down = status.health === 'down';
    state.message = status.message;
    if (state.down && !wasDown) {
      this.logger.warn(
        { adapter: adapter.id, chain: this.chain, message: status.message },
        'feed down',
      );
    }
    this.refreshHealth(this.clock.now());
  }

  private handleFee(adapter: FeedAdapter, fee: NetworkFeeState, fallback: boolean): void {
    if (!this.running || fee.chain !== this.chain) return;
    if (fallback && this.fees !== null && this.clock.now() - this.fees.ts <= this.downAfterMs)
      return;
    if (fallback && this.mode === 'live' && !this.anyVenueSubstituted()) return;
    if (!fallback || this.fees === null || this.fees.ts < fee.ts) {
      this.fees = fee;
      this.emitter.emit('fees', fee);
    }
    void adapter;
  }

  // ---- health, fallback, aggregation ----

  /**
   * Manager defaults unless the adapter declares its own for the venue (a block-cadence DEX venue
   * is not stale after 5 s); `down` is never below `stale`.
   */
  private thresholdsFor(adapter: FeedAdapter, venue: string): HealthThresholds {
    const own = adapter.healthThresholds?.(venue);
    if (own === undefined)
      return { staleAfterMs: this.staleAfterMs, downAfterMs: this.downAfterMs };
    return {
      staleAfterMs: own.staleAfterMs,
      downAfterMs: Math.max(own.staleAfterMs, own.downAfterMs),
    };
  }

  private healthFor(state: VenueState, now: number): FeedHealth {
    const adapter = this.adapters.get(state.adapterId);
    if (adapter === undefined) return 'down';
    if (state.lastTs === null) return 'down';
    const { staleAfterMs, downAfterMs } = this.thresholdsFor(adapter.adapter, state.venue);
    const age = now - state.lastTs;
    if (age > downAfterMs) return 'down';
    if (adapter.down) return age <= staleAfterMs ? 'stale' : 'down';
    return age <= staleAfterMs ? 'live' : 'stale';
  }

  private refreshHealth(now: number): void {
    for (const state of this.venues.values()) {
      const health = this.healthFor(state, now);
      if (health !== 'live') state.unhealthySince ??= now;
      else state.unhealthySince = null;
      const effective = this.effectiveQuote(state);
      const source: QuoteSource = effective?.source ?? 'live';
      const effectiveHealth: FeedHealth =
        health === 'down' && effective !== null && effective.source === 'simulated'
          ? 'live'
          : health;
      if (effectiveHealth !== state.health || source !== state.source) {
        state.health = effectiveHealth;
        state.source = source;
        this.emitter.emit('status', this.statusOf(state));
      }
    }
    this.manageFallback(now);
  }

  private check(): void {
    if (!this.running) return;
    this.refreshHealth(this.clock.now());
  }

  /** Whether `state` has been down past the fallback grace period (per venue, not per manager). */
  private pastGrace(state: VenueState, now: number): boolean {
    return (
      state.adapterId !== '' &&
      this.healthFor(state, now) === 'down' &&
      state.unhealthySince !== null &&
      now - state.unhealthySince >= this.fallbackAfterMs
    );
  }

  private manageFallback(now: number): void {
    if (this.fallback !== 'simulated' || this.mode === 'simulated' || !this.running) return;
    const needed = [...this.venues.values()].some((state) => this.pastGrace(state, now));
    if (needed && !this.fallbackRunning) {
      this.fallbackRunning = true;
      const adapter = this.fallbackAdapter ?? this.createFallbackAdapter();
      this.fallbackAdapter = adapter;
      this.logger.warn(
        { chain: this.chain, env: this.env },
        'live venue down: simulated fallback on (badged)',
      );
      const pending: Promise<void> = adapter
        .start(this.sinkFor(adapter, true))
        .then(async () => {
          // stop() ran while the fallback was starting: do not leave its tick loop running.
          if (!this.running) await this.safeStop(adapter);
        })
        .catch((error: unknown) => {
          this.fallbackRunning = false;
          this.logger.error({ err: errorMessage(error) }, 'fallback adapter failed to start');
        })
        .finally(() => {
          if (this.fallbackStarting === pending) this.fallbackStarting = null;
        });
      this.fallbackStarting = pending;
    } else if (
      !needed &&
      this.fallbackRunning &&
      this.fallbackStarting === null &&
      this.fallbackAdapter !== null
    ) {
      // Every live venue recovered (or is within its grace period): the simulator stops and the
      // next outage waits the full grace period again instead of being substituted at once.
      this.fallbackRunning = false;
      for (const state of this.venues.values()) state.simulated = null;
      this.logger.info({ chain: this.chain }, 'live venues recovered: simulated fallback off');
      void this.safeStop(this.fallbackAdapter);
    }
  }

  private createFallbackAdapter(): FeedAdapter {
    if (this.options.fallbackAdapter !== undefined) return this.options.fallbackAdapter(this.chain);
    const seed = this.options.simSeed ?? Math.floor(this.random() * 2 ** 32);
    return new SimulatedAdapter(this.chain, { seed, clock: this.clock, logger: this.logger });
  }

  private substitutionAllowed(state: VenueState): boolean {
    const now = this.clock.now();
    if (
      this.fallback !== 'simulated' ||
      !this.fallbackRunning ||
      this.fallbackAdapter === null ||
      state.simulated === null
    ) {
      return false;
    }
    // Freshness on the fallback adapter's own cadence: a simulated block-cadence venue re-emits
    // its quote with the block timestamp for a whole block and is not stale after 5 s.
    const { staleAfterMs } = this.thresholdsFor(this.fallbackAdapter, state.venue);
    return now - state.simulated.ts <= staleAfterMs && this.pastGrace(state, now);
  }

  /**
   * Factor that moves the fallback simulator's price level onto the live market: the median mid of
   * the venues that still have a current non-simulated quote over the simulator's own reference
   * (the median of its venue mids). The simulator starts at a fixed profile price and random-walks
   * from there, so without this a substituted leg sits far from the live legs of the same snapshot
   * and every scan reports a phantom spread. 1 when no venue of the chain is live: an
   * all-simulated book is consistent with itself and is used as it is.
   */
  private fallbackScale(now: number): number {
    const live: number[] = [];
    const simulated: number[] = [];
    for (const state of this.venues.values()) {
      if (state.simulated !== null) simulated.push(state.simulated.mid);
      if (
        state.quote !== null &&
        state.quote.source !== 'simulated' &&
        this.healthFor(state, now) !== 'down'
      ) {
        live.push(state.quote.mid);
      }
    }
    const liveMid = medianNumber(live);
    const simulatedMid = medianNumber(simulated);
    if (liveMid === null || simulatedMid === null) return 1;
    const scale = liveMid / simulatedMid;
    return Number.isFinite(scale) && scale > 0 ? scale : 1;
  }

  /**
   * The live quote while the venue is not down, the simulated substitute when allowed, otherwise
   * nothing: a venue without a current price has no quote to trade on, so a frozen leg can never be
   * priced against itself (its status still carries `lastTs` and `health: 'down'`). The substitute
   * keeps the venue's simulated basis relative to the simulator's reference but is anchored to the
   * live market while any venue of the chain is live (`fallbackScale`).
   */
  private effectiveQuote(state: VenueState): VenueQuote | null {
    const now = this.clock.now();
    const health = this.healthFor(state, now);
    if (health !== 'down') return state.quote;
    if (state.simulated !== null && this.substitutionAllowed(state)) {
      return rescaleQuote(state.simulated, this.fallbackScale(now));
    }
    return null;
  }

  private effectiveQuotes(): VenueQuote[] {
    const out: VenueQuote[] = [];
    for (const state of this.venues.values()) {
      const q = this.effectiveQuote(state);
      if (q !== null) out.push(q);
    }
    return out;
  }

  private anyVenueSubstituted(): boolean {
    const now = this.clock.now();
    return [...this.venues.values()].some(
      (state) => this.healthFor(state, now) === 'down' && this.substitutionAllowed(state),
    );
  }

  private statusOf(state: VenueState): FeedStatus {
    const adapter = this.adapters.get(state.adapterId);
    const status: FeedStatus = {
      id: state.venue,
      chain: this.chain,
      kind: state.kind,
      health: state.health,
      source: state.source,
      lastTs: state.lastTs,
    };
    const message =
      state.source === 'simulated' && state.quote?.source !== 'simulated'
        ? 'simulated fallback'
        : adapter?.message;
    if (message !== undefined) status.message = message;
    return status;
  }

  private dataSource(): DataSource {
    const sources = new Set<QuoteSource>();
    for (const state of this.venues.values()) {
      if (state.health !== 'live') continue;
      const quote = this.effectiveQuote(state);
      if (quote !== null) sources.add(quote.source);
    }
    if (sources.size === 0) return 'down';
    if (sources.size > 1) return 'mixed';
    if (sources.has('simulated')) return 'simulated';
    if (sources.has('replay')) return 'replay';
    return 'live';
  }
}
