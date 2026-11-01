import type { Chain, FeedKind, FeedStatus, NetworkFeeState, VenueQuote } from '@arb/core';

/** Where an adapter delivers its output. The FeedManager implements this. */
export interface FeedSink {
  onQuote(quote: VenueQuote): void;
  onStatus(status: FeedStatus): void;
  onNetworkFee(fee: NetworkFeeState): void;
}

/** ARCHITECTURE §4. One adapter serves one chain; CEX connections are shared across chains via views. */
export interface FeedAdapter {
  readonly id: string;
  readonly chain: Chain;
  readonly kind: FeedKind;
  /** Venue ids this adapter produces quotes for (the manager tracks health per venue). */
  readonly venues: readonly string[];
  /**
   * Optional health thresholds for one of this adapter's venues, overriding the FeedManager
   * defaults (5 s stale / 20 s down): a venue that updates once per block declares its cadence
   * here. `undefined` keeps the defaults.
   */
  healthThresholds?(venue: string): HealthThresholds | undefined;
  start(sink: FeedSink): Promise<void>;
  stop(): Promise<void>;
}

/** Update-age thresholds of a venue: `stale` past `staleAfterMs`, `down` past `downAfterMs`. */
export interface HealthThresholds {
  staleAfterMs: number;
  downAfterMs: number;
}

/** pino-compatible subset: (obj, msg). The API injects its pino instance; tests use the noop. */
export interface Logger {
  debug(obj: object, msg?: string): void;
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
}

export const noopLogger: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

/** Opaque timer handle (a Node Timeout in production, any object in a fake clock). */
export type TimerHandle = object;

/** Every timer and timestamp in this package goes through a Clock so tests control time. */
export interface Clock {
  now(): number;
  setTimeout(fn: () => void, ms: number): TimerHandle;
  clearTimeout(handle: TimerHandle): void;
  setInterval(fn: () => void, ms: number): TimerHandle;
  clearInterval(handle: TimerHandle): void;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (handle) => {
    globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>);
  },
  setInterval: (fn, ms) => globalThis.setInterval(fn, ms),
  clearInterval: (handle) => {
    globalThis.clearInterval(handle as ReturnType<typeof globalThis.setInterval>);
  },
};

/** Uniform random in [0, 1). Production uses Math.random; tests pass a seeded core Rng's `next`. */
export type RandomFn = () => number;

export const FEED_MODES = ['live', 'simulated', 'replay'] as const;
export type FeedMode = (typeof FEED_MODES)[number];

export const FEED_FALLBACKS = ['simulated', 'none'] as const;
export type FeedFallback = (typeof FEED_FALLBACKS)[number];

export const APP_ENVS = ['dev', 'beta', 'prod'] as const;
export type AppEnv = (typeof APP_ENVS)[number];
