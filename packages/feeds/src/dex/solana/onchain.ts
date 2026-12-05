import {
  SOL,
  TOKENS,
  USDC_SOLANA,
  getVenue,
  networkFeeUsdFor,
  pairForChain,
  quoteFromDexAmounts,
  quoteFromDexMid,
  type FeedHealth,
  type FeedStatus,
  type QuoteMeta,
  type SolanaFeeState,
  type VenueQuote,
} from '@arb/core';
import { address, type Address } from '@solana/kit';
import { FeedConfigError, FeedParseError, FeedTimeoutError, errorMessage } from '../../errors.js';
import {
  noopLogger,
  systemClock,
  type Clock,
  type FeedAdapter,
  type FeedSink,
  type Logger,
  type RandomFn,
  type TimerHandle,
} from '../../types.js';
import { RateLimiter } from '../../util/rateLimiter.js';
import { withRetry } from '../../util/retry.js';
import type { MeteoraPoolInfo, OrcaPoolInfo, PoolDiscovery, RaydiumPoolInfo } from './discovery.js';
import { solanaFeeStateFrom } from './fees.js';
import {
  decodeBase64Account,
  decodeLbPair,
  decodeSplTokenAmount,
  decodeWhirlpool,
  lbPairBaseFeeBps,
  lbPairPrice,
  vaultPrice,
  whirlpoolFeeBps,
  whirlpoolPrice,
} from './layouts.js';
import type { SolanaAccountInfo, SolanaRpcLike } from './rpc.js';
import { SolanaDexShared, rescaleAmounts } from './shared.js';

export const SOLANA_ONCHAIN_VENUES = ['raydium', 'orca', 'meteora'] as const;
export type SolanaOnchainVenue = (typeof SOLANA_ONCHAIN_VENUES)[number];

export const SOLANA_ONCHAIN_ADAPTER_ID = 'solana-onchain';
export const DEFAULT_SOLANA_POLL_MS = 1_000;
export const DEFAULT_SOLANA_FEE_REFRESH_MS = 10_000;
export const DEFAULT_SOLANA_OVERRIDE_MAX_AGE_MS = 15_000;
/** Public RPC allows 100 requests / 10 s per IP (ARCHITECTURE §3.2); stay well inside it. */
export const DEFAULT_SOLANA_RPC_RATE_PER_SEC = 5;
/**
 * Bound of one RPC attempt. The @solana/kit HTTP transport sets no timeout of its own, so without
 * this a stalled response holds the tick until Node's 300 s default and nothing is retried.
 */
export const DEFAULT_SOLANA_RPC_TIMEOUT_MS = 5_000;
/**
 * Longest the first tick after start() waits for pool discovery, so a normal boot reads every pool
 * in its first `getMultipleAccounts`. A later tick never waits for discovery while any pool is known.
 */
export const DEFAULT_SOLANA_DISCOVERY_WAIT_MS = 2_000;

export interface SolanaOnchainAdapterOptions {
  rpc: SolanaRpcLike;
  discovery: PoolDiscovery;
  notionalUsd: number;
  venues?: readonly SolanaOnchainVenue[];
  pollMs?: number;
  feeRefreshMs?: number;
  overrideMaxAgeMs?: number;
  discoveryWaitMs?: number;
  rpcTimeoutMs?: number;
  jitoTipLamports?: bigint;
  shared?: SolanaDexShared;
  limiter?: RateLimiter;
  logger?: Logger;
  clock?: Clock;
  random?: RandomFn;
}

interface RaydiumTarget {
  venue: 'raydium';
  info: RaydiumPoolInfo;
  addresses: [Address, Address];
}

interface OrcaTarget {
  venue: 'orca';
  info: OrcaPoolInfo;
  addresses: [Address];
}

interface MeteoraTarget {
  venue: 'meteora';
  info: MeteoraPoolInfo;
  addresses: [Address];
}

type PoolTarget = RaydiumTarget | OrcaTarget | MeteoraTarget;

export interface DecodedPool {
  venue: SolanaOnchainVenue;
  mid: number;
  tvlUsd: number;
  lpFeeBps: number;
}

function toAddress(value: string, what: string): Address {
  try {
    return address(value);
  } catch (error) {
    throw new FeedParseError(`${what}: invalid address`, { cause: error });
  }
}

/**
 * Live Solana DEX prices from on-chain account reads: one `getMultipleAccounts` per tick for the
 * Raydium AMM v4 vaults, the Orca Whirlpool and the Meteora LbPair, plus `getRecentPrioritizationFees`
 * every `feeRefreshMs` (ARCHITECTURE §3.2, §3.3). Quotes use core `quoteFromDexMid` on virtual
 * reserves from TVL, or `quoteFromDexAmounts` when the Jupiter poller has a fresh per-venue quote.
 */
export class SolanaOnchainAdapter implements FeedAdapter {
  readonly id = SOLANA_ONCHAIN_ADAPTER_ID;
  readonly chain = 'solana' as const;
  readonly kind = 'dex' as const;
  readonly venues: readonly SolanaOnchainVenue[];
  readonly shared: SolanaDexShared;
  readonly stats = { ticks: 0, failures: 0, quotes: 0, overrides: 0 };
  private readonly logger: Logger;
  private readonly clock: Clock;
  private readonly limiter: RateLimiter;
  private readonly pollMs: number;
  private readonly feeRefreshMs: number;
  private readonly overrideMaxAgeMs: number;
  private readonly discoveryWaitMs: number;
  private readonly rpcTimeoutMs: number;
  /** Last good target per venue: a tick quotes from these and never waits for a REST host. */
  private readonly targets = new Map<SolanaOnchainVenue, PoolTarget>();
  /** Last discovery error logged per venue (a negative-cached error repeats on every tick). */
  private readonly discoveryErrors = new Map<SolanaOnchainVenue, unknown>();
  private discoveryAwaited = false;
  private sink: FeedSink | null = null;
  private abort = new AbortController();
  private timer: TimerHandle | null = null;
  private running = false;
  private inFlight: Promise<void> | null = null;
  private health: FeedHealth = 'down';
  private lastTs: number | null = null;
  private feeFetchedAt: number | null = null;

  constructor(private readonly options: SolanaOnchainAdapterOptions) {
    if (!Number.isFinite(options.notionalUsd) || options.notionalUsd <= 0) {
      throw new FeedConfigError('notionalUsd must be a positive number');
    }
    this.venues = options.venues ?? SOLANA_ONCHAIN_VENUES;
    if (this.venues.length === 0)
      throw new FeedConfigError('at least one Solana venue is required');
    this.logger = options.logger ?? noopLogger;
    this.clock = options.clock ?? systemClock;
    this.shared = options.shared ?? new SolanaDexShared();
    this.limiter =
      options.limiter ?? new RateLimiter(DEFAULT_SOLANA_RPC_RATE_PER_SEC, 5, this.clock);
    this.pollMs = options.pollMs ?? DEFAULT_SOLANA_POLL_MS;
    this.feeRefreshMs = options.feeRefreshMs ?? DEFAULT_SOLANA_FEE_REFRESH_MS;
    this.overrideMaxAgeMs = options.overrideMaxAgeMs ?? DEFAULT_SOLANA_OVERRIDE_MAX_AGE_MS;
    this.discoveryWaitMs = options.discoveryWaitMs ?? DEFAULT_SOLANA_DISCOVERY_WAIT_MS;
    this.rpcTimeoutMs = options.rpcTimeoutMs ?? DEFAULT_SOLANA_RPC_TIMEOUT_MS;
    if (!(this.rpcTimeoutMs > 0)) throw new FeedConfigError('rpcTimeoutMs must be > 0');
  }

  start(sink: FeedSink): Promise<void> {
    if (this.running) return Promise.resolve();
    this.running = true;
    this.sink = sink;
    this.abort = new AbortController();
    this.discoveryAwaited = false;
    this.emitStatus('down', 'starting');
    this.runTick();
    return Promise.resolve();
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    this.abort.abort();
    if (this.timer !== null) {
      this.clock.clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.inFlight !== null) await this.inFlight;
    this.emitStatus('down', 'stopped');
    this.sink = null;
  }

  private runTick(): void {
    if (!this.running) return;
    this.inFlight = this.tick()
      .then(() => {
        this.stats.ticks += 1;
      })
      .catch((error: unknown) => {
        this.stats.failures += 1;
        if (!this.running) return;
        this.logger.warn({ adapter: this.id, err: errorMessage(error) }, 'solana tick failed');
        this.emitStatus('down', errorMessage(error));
      })
      .finally(() => {
        this.inFlight = null;
        if (!this.running) return;
        this.timer = this.clock.setTimeout(() => {
          this.timer = null;
          this.runTick();
        }, this.pollMs);
      });
  }

  private async rpcCall<T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const signal = this.abort.signal;
    return withRetry(
      async () => {
        await this.limiter.acquire(signal);
        return this.bounded(fn, signal);
      },
      {
        attempts: 3,
        baseMs: 250,
        capMs: 2_000,
        clock: this.clock,
        random: this.options.random,
        signal,
      },
    );
  }

  /**
   * One RPC attempt bounded by `rpcTimeoutMs` on the injected clock. The attempt gets its own
   * AbortController (chained to the adapter's), so a timed-out request is cancelled and the
   * FeedTimeoutError lets withRetry send the next one instead of waiting on a stalled socket.
   */
  private bounded<T>(fn: (signal: AbortSignal) => Promise<T>, outer: AbortSignal): Promise<T> {
    const attempt = new AbortController();
    const onOuterAbort = (): void => {
      attempt.abort();
    };
    outer.addEventListener('abort', onOuterAbort, { once: true });
    return new Promise<T>((resolve, reject) => {
      const timer = this.clock.setTimeout(() => {
        attempt.abort();
        reject(new FeedTimeoutError(`Solana RPC timeout after ${String(this.rpcTimeoutMs)} ms`));
      }, this.rpcTimeoutMs);
      fn(attempt.signal)
        .then(resolve, reject)
        .finally(() => {
          this.clock.clearTimeout(timer);
          outer.removeEventListener('abort', onOuterAbort);
        });
    });
  }

  /**
   * Targets to read this tick. Every venue is looked up independently and in parallel; a lookup
   * that succeeds replaces the venue's target, one that fails or is still pending leaves the last
   * good target in place. Discovery is only awaited when there is nothing to quote from yet: the
   * first tick gives it `discoveryWaitMs`, and a tick without any known pool waits for the first
   * one. A slow or failing REST host therefore never delays the venues whose pool is known.
   */
  private async ensureTargets(): Promise<PoolTarget[]> {
    const signal = this.abort.signal;
    const lookups = this.venues.map((venue) => this.lookupTarget(venue, signal));
    if (!this.discoveryAwaited) {
      this.discoveryAwaited = true;
      await this.settledWithin(Promise.all(lookups), this.discoveryWaitMs);
    }
    if (this.targets.size === 0) await firstFound(lookups);
    const targets: PoolTarget[] = [];
    for (const venue of this.venues) {
      const target = this.targets.get(venue);
      if (target !== undefined) targets.push(target);
    }
    return targets;
  }

  /** Resolves to whether the venue's target was (re)resolved; never rejects. */
  private async lookupTarget(venue: SolanaOnchainVenue, signal: AbortSignal): Promise<boolean> {
    try {
      await this.resolveTarget(venue, signal);
      this.discoveryErrors.delete(venue);
      return true;
    } catch (error) {
      if (this.running && this.discoveryErrors.get(venue) !== error) {
        this.discoveryErrors.set(venue, error);
        this.logger.warn(
          { venue, err: errorMessage(error), usingLastTarget: this.targets.has(venue) },
          'pool discovery failed',
        );
      }
      return false;
    }
  }

  /** Resolves when `work` (which never rejects) settles or after `ms` on the clock, whichever is first. */
  private settledWithin(work: Promise<unknown>, ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const handle = this.clock.setTimeout(resolve, ms);
      void work.then(() => {
        this.clock.clearTimeout(handle);
        resolve();
      });
    });
  }

  private async resolveTarget(venue: SolanaOnchainVenue, signal: AbortSignal): Promise<PoolTarget> {
    const discovery = this.options.discovery;
    switch (venue) {
      case 'raydium': {
        const info = await discovery.raydium(signal);
        const target: RaydiumTarget = {
          venue,
          info,
          addresses: [
            toAddress(info.baseVault, 'raydium base vault'),
            toAddress(info.quoteVault, 'raydium quote vault'),
          ],
        };
        this.targets.set(venue, target);
        return target;
      }
      case 'orca': {
        const info = await discovery.orca(signal);
        const target: OrcaTarget = {
          venue,
          info,
          addresses: [toAddress(info.address, 'orca whirlpool')],
        };
        this.targets.set(venue, target);
        return target;
      }
      case 'meteora': {
        const info = await discovery.meteora(signal);
        const target: MeteoraTarget = {
          venue,
          info,
          addresses: [toAddress(info.address, 'meteora lb pair')],
        };
        this.targets.set(venue, target);
        return target;
      }
    }
  }

  private async refreshFeesIfDue(now: number): Promise<SolanaFeeState> {
    const current = this.shared.feeState;
    if (
      current !== null &&
      this.feeFetchedAt !== null &&
      now - this.feeFetchedAt < this.feeRefreshMs
    ) {
      return current;
    }
    try {
      const fees = await this.rpcCall((signal) =>
        this.options.rpc.getRecentPrioritizationFees(signal),
      );
      const state = solanaFeeStateFrom(fees, this.clock.now(), this.options.jitoTipLamports ?? 0n);
      this.shared.feeState = state;
      this.feeFetchedAt = this.clock.now();
      this.sink?.onNetworkFee(state);
      return state;
    } catch (error) {
      if (current !== null) {
        this.logger.warn({ err: errorMessage(error) }, 'priority fee refresh failed, keeping last');
        return current;
      }
      throw error;
    }
  }

  private async tick(): Promise<void> {
    const targets = await this.ensureTargets();
    if (targets.length === 0) throw new FeedParseError('no Solana pool could be discovered');
    const feeState = await this.refreshFeesIfDue(this.clock.now());
    const addresses = targets.flatMap((t) => t.addresses);
    const accounts = await this.rpcCall((signal) =>
      this.options.rpc.getMultipleAccounts(addresses, signal),
    );
    if (accounts.length !== addresses.length) {
      throw new FeedParseError('getMultipleAccounts returned an unexpected number of accounts');
    }
    const now = this.clock.now();
    let offset = 0;
    let emitted = 0;
    for (const target of targets) {
      const slice = accounts.slice(offset, offset + target.addresses.length);
      offset += target.addresses.length;
      try {
        const decoded = decodePool(target, slice);
        this.emitQuote(decoded, feeState, now);
        emitted += 1;
      } catch (error) {
        this.logger.warn({ venue: target.venue, err: errorMessage(error) }, 'pool decode failed');
        this.options.discovery.invalidate(target.venue);
      }
    }
    if (emitted === 0) throw new FeedParseError('no Solana pool could be decoded');
    this.lastTs = now;
    this.emitStatus('live', 'ok');
  }

  private emitQuote(pool: DecodedPool, feeState: SolanaFeeState, now: number): void {
    const venue = getVenue('solana', pool.venue);
    const networkFeeUsd = networkFeeUsdFor(venue, feeState, pool.mid);
    const decimals = { base: TOKENS.solana.base.decimals, quote: TOKENS.solana.quote.decimals };
    const meta: QuoteMeta = {
      venue: pool.venue,
      chain: 'solana',
      pair: pairForChain('solana'),
      ts: now,
      source: 'live',
    };
    const override = this.shared.getOverride(pool.venue, now, this.overrideMaxAgeMs);
    let quote: VenueQuote;
    if (override !== null) {
      this.stats.overrides += 1;
      // Jupiter's fee + impact ratio at the live pool price: the quote follows the pool, so a move
      // since the capture cannot show up as a phantom DEX→DEX spread against a frozen leg.
      quote = quoteFromDexAmounts(
        { ...rescaleAmounts(override.amounts, override.mid, pool.mid), mid: pool.mid },
        decimals,
        networkFeeUsd,
        pool.lpFeeBps,
        { ...meta, latencyMs: override.latencyMs },
      );
    } else {
      quote = quoteFromDexMid(
        pool.mid,
        pool.tvlUsd,
        pool.lpFeeBps,
        this.options.notionalUsd,
        networkFeeUsd,
        decimals,
        meta,
      );
    }
    this.shared.setMid(pool.venue, pool.mid, now);
    this.stats.quotes += 1;
    this.sink?.onQuote(quote);
  }

  private emitStatus(health: FeedHealth, message: string): void {
    if (health === this.health && health === 'live') return;
    this.health = health;
    const status: FeedStatus = {
      id: this.id,
      chain: 'solana',
      kind: 'dex',
      health,
      source: 'live',
      lastTs: this.lastTs,
      message,
    };
    this.sink?.onStatus(status);
  }
}

function accountBytes(account: SolanaAccountInfo | null | undefined, what: string): Uint8Array {
  if (account === null || account === undefined)
    throw new FeedParseError(`${what}: account not found`);
  return decodeBase64Account(account.data[0]);
}

/** Pure decoding step, exported for tests with synthetic account bytes. */
export function decodePool(
  target: PoolTarget,
  accounts: readonly (SolanaAccountInfo | null)[],
): DecodedPool {
  switch (target.venue) {
    case 'raydium': {
      const base = decodeSplTokenAmount(accountBytes(accounts[0], 'raydium base vault'));
      const quote = decodeSplTokenAmount(accountBytes(accounts[1], 'raydium quote vault'));
      const mid = vaultPrice(base, quote, target.info.baseDecimals, target.info.quoteDecimals);
      // AMM v4 is a true constant-product pool: its live reserves are the virtual reserves.
      const tvlUsd = 2 * (Number(quote) / 10 ** target.info.quoteDecimals);
      return { venue: 'raydium', mid, tvlUsd, lpFeeBps: target.info.feeBps };
    }
    case 'orca': {
      const state = decodeWhirlpool(accountBytes(accounts[0], 'orca whirlpool'));
      const mints = [state.tokenMintA, state.tokenMintB];
      if (!mints.includes(SOL.address) || !mints.includes(USDC_SOLANA.address)) {
        throw new FeedParseError('orca whirlpool: mints are not SOL/USDC');
      }
      const baseIsA = state.tokenMintA === SOL.address;
      const decA = baseIsA ? SOL.decimals : USDC_SOLANA.decimals;
      const decB = baseIsA ? USDC_SOLANA.decimals : SOL.decimals;
      const bPerA = whirlpoolPrice(state.sqrtPrice, decA, decB);
      const mid = baseIsA ? bPerA : 1 / bPerA;
      return {
        venue: 'orca',
        mid,
        tvlUsd: target.info.tvlUsd,
        lpFeeBps: whirlpoolFeeBps(state.feeRate),
      };
    }
    case 'meteora': {
      const state = decodeLbPair(accountBytes(accounts[0], 'meteora lb pair'));
      const mints = [state.tokenXMint, state.tokenYMint];
      if (!mints.includes(SOL.address) || !mints.includes(USDC_SOLANA.address)) {
        throw new FeedParseError('meteora lb pair: mints are not SOL/USDC');
      }
      const baseIsX = state.tokenXMint === SOL.address;
      const decX = baseIsX ? SOL.decimals : USDC_SOLANA.decimals;
      const decY = baseIsX ? USDC_SOLANA.decimals : SOL.decimals;
      const yPerX = lbPairPrice(state.activeId, state.binStep, decX, decY);
      const mid = baseIsX ? yPerX : 1 / yPerX;
      const lpFeeBps = lbPairBaseFeeBps(state.baseFactor, state.binStep, state.baseFeePowerFactor);
      return { venue: 'meteora', mid, tvlUsd: target.info.tvlUsd, lpFeeBps };
    }
  }
}

/** Resolves once one lookup found a target, or once all of them finished without one. */
function firstFound(lookups: readonly Promise<boolean>[]): Promise<void> {
  return new Promise<void>((resolve) => {
    let remaining = lookups.length;
    if (remaining === 0) resolve();
    for (const lookup of lookups) {
      void lookup.then((found) => {
        remaining -= 1;
        if (found || remaining === 0) resolve();
      });
    }
  });
}

export type { PoolTarget };
