import {
  MarketSimulator,
  getVenue,
  venuesForChain,
  type Chain,
  type FeedStatus,
  type ProfileOverrides,
  type SimTick,
} from '@arb/core';
import { FeedConfigError } from '../errors.js';
import {
  noopLogger,
  systemClock,
  type Clock,
  type FeedAdapter,
  type FeedSink,
  type HealthThresholds,
  type Logger,
  type TimerHandle,
} from '../types.js';

export const SIMULATED_ADAPTER_ID = 'simulated';
export const DEFAULT_SIM_TICK_MS = 1_000;
/** DEX venues whose pool state moves slower than this keep the manager's default thresholds. */
const BLOCK_CADENCE_MIN_MS = 5_000;

export interface SimulatedAdapterOptions {
  seed: number;
  tickIntervalMs?: number;
  notionalUsd?: number;
  overrides?: ProfileOverrides;
  clock?: Clock;
  logger?: Logger;
}

/**
 * Wraps the core MarketSimulator on the injected Clock: one tick per `tickIntervalMs`, the first
 * one at start(). Same seed + same clock ⇒ identical quotes (ARCHITECTURE §4 "Simulated feed").
 * Every quote carries `source: 'simulated'` so the API and UI can badge it.
 */
export class SimulatedAdapter implements FeedAdapter {
  readonly id = SIMULATED_ADAPTER_ID;
  readonly kind = 'sim' as const;
  readonly venues: readonly string[];
  readonly simulator: MarketSimulator;
  readonly tickIntervalMs: number;
  private readonly clock: Clock;
  private readonly logger: Logger;
  private sink: FeedSink | null = null;
  private timer: TimerHandle | null = null;
  private ticks = 0;

  constructor(
    readonly chain: Chain,
    options: SimulatedAdapterOptions,
  ) {
    if (!Number.isFinite(options.seed)) throw new FeedConfigError('seed must be finite');
    this.tickIntervalMs = options.tickIntervalMs ?? DEFAULT_SIM_TICK_MS;
    if (!(this.tickIntervalMs > 0)) throw new FeedConfigError('tickIntervalMs must be > 0');
    this.clock = options.clock ?? systemClock;
    this.logger = options.logger ?? noopLogger;
    this.simulator = new MarketSimulator(chain, options.seed, options.overrides ?? {}, {
      notionalUsd: options.notionalUsd ?? 1_000,
    });
    this.venues = venuesForChain(chain).map((v) => v.id);
  }

  get tickCount(): number {
    return this.ticks;
  }

  /**
   * Simulated DEX pools only move on block boundaries (`dexUpdateIntervalMs`, 12 s on Ethereum) and
   * carry the block's timestamp, so their health cadence is two and four blocks like the live
   * Ethereum DEX adapter; CEX venues tick every second and keep the defaults.
   */
  healthThresholds(venue: string): HealthThresholds | undefined {
    const interval = this.simulator.profile.dexUpdateIntervalMs;
    if (interval < BLOCK_CADENCE_MIN_MS || getVenue(this.chain, venue).kind !== 'dex') {
      return undefined;
    }
    return { staleAfterMs: 2 * interval, downAfterMs: 4 * interval };
  }

  start(sink: FeedSink): Promise<void> {
    if (this.sink !== null) return Promise.resolve();
    this.sink = sink;
    sink.onStatus(this.status('live', 'simulated'));
    this.tick();
    this.timer = this.clock.setInterval(() => {
      this.tick();
    }, this.tickIntervalMs);
    return Promise.resolve();
  }

  stop(): Promise<void> {
    if (this.timer !== null) {
      this.clock.clearInterval(this.timer);
      this.timer = null;
    }
    const sink = this.sink;
    this.sink = null;
    sink?.onStatus(this.status('down', 'stopped'));
    return Promise.resolve();
  }

  /** Advances the simulator one step at the clock's current time and emits the result. */
  tick(): SimTick | null {
    const sink = this.sink;
    if (sink === null) return null;
    const now = this.clock.now();
    let result: SimTick;
    try {
      result = this.simulator.tick(now);
    } catch (error) {
      this.logger.error({ chain: this.chain, err: String(error) }, 'simulator tick failed');
      return null;
    }
    this.ticks += 1;
    sink.onNetworkFee(result.networkFee);
    for (const quote of result.quotes) sink.onQuote(quote);
    return result;
  }

  private status(health: FeedStatus['health'], message: string): FeedStatus {
    return {
      id: this.id,
      chain: this.chain,
      kind: this.kind,
      health,
      source: 'simulated',
      lastTs: this.ticks === 0 ? null : this.clock.now(),
      message,
    };
  }
}
