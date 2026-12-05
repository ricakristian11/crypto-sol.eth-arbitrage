import { SOL, USDC_SOLANA } from '@arb/core';
import { z } from 'zod';
import { FeedError, FeedParseError, errorMessage } from '../../errors.js';
import { noopLogger, systemClock, type Clock, type Logger, type RandomFn } from '../../types.js';
import { fetchJson, type FetchLike } from '../../util/fetchJson.js';
import { toNonNegativeNumber } from '../../util/numbers.js';
import { RateLimiter } from '../../util/rateLimiter.js';
import { withRetry } from '../../util/retry.js';

/**
 * Pool discovery through the keyless REST APIs (ARCHITECTURE §3.2). Responses are minutes stale,
 * so only addresses, TVL and fee tiers are taken from them; prices come from the chain.
 */
export const RAYDIUM_API_HOST = 'api-v3.raydium.io';
export const ORCA_API_HOST = 'api.orca.so';
export const METEORA_API_HOST = 'dlmm.datapi.meteora.ag';

export const RAYDIUM_POOL_INFO_URL =
  `https://${RAYDIUM_API_HOST}/pools/info/mint?mint1=${SOL.address}&mint2=${USDC_SOLANA.address}` +
  '&poolType=standard&poolSortField=liquidity&sortType=desc&pageSize=1&page=1';
export const RAYDIUM_POOL_KEYS_URL = `https://${RAYDIUM_API_HOST}/pools/key/ids?ids=`;
export const ORCA_POOLS_URL = `https://${ORCA_API_HOST}/v2/solana/pools`;
/**
 * `GET /pools` is paginated (10 rows of ~138 000 by default), so the SOL/USDC pools are selected
 * server-side by exact mint, blacklisted pools are dropped and the deepest come first (`filter_by`,
 * `sort_by`, `page_size` as in the API's OpenAPI document, `/api-docs/openapi.json`). Only the
 * SOL-as-X ordering is requested: it holds the deep pools (the USDC-as-X ones are ~20× smaller),
 * and the documented multi-value form `token_x=[a|b]` matched nothing when tried against the live
 * API on 2026-12-05.
 */
export const METEORA_POOLS_URL =
  `https://${METEORA_API_HOST}/pools?` +
  new URLSearchParams({
    filter_by: `token_x=${SOL.address} && token_y=${USDC_SOLANA.address} && is_blacklisted=false`,
    sort_by: 'tvl:desc',
    page_size: '20',
  }).toString();

export const DEFAULT_DISCOVERY_TTL_MS = 5 * 60 * 1000;
export const DEFAULT_DISCOVERY_MAX_BYTES = 8 * 1024 * 1024;
export const DEFAULT_DISCOVERY_TIMEOUT_MS = 15_000;
/** A failed load is not repeated before this long; the delay doubles per consecutive failure up to the TTL. */
export const DISCOVERY_FAILURE_BACKOFF_MS = 30_000;
/** `invalidate(venue)` forces at most one re-download per venue in this window. */
export const DISCOVERY_INVALIDATE_MIN_INTERVAL_MS = 60_000;

const base58 = z.string().min(32).max(44);
const numberish = z.union([z.number(), z.string()]);

const RaydiumMintSchema = z.object({ address: base58, decimals: z.number().int().min(0).max(18) });

export const RaydiumPoolInfoSchema = z.object({
  success: z.boolean(),
  data: z.object({
    data: z.array(
      z.object({
        id: base58,
        programId: base58,
        mintA: RaydiumMintSchema,
        mintB: RaydiumMintSchema,
        /** Fraction, e.g. 0.0025 for AMM v4. */
        feeRate: z.number().nonnegative().max(1),
        tvl: z.number().nonnegative(),
      }),
    ),
  }),
});

export const RaydiumPoolKeysSchema = z.object({
  success: z.boolean(),
  data: z.array(
    z.object({
      id: base58,
      programId: base58,
      mintA: RaydiumMintSchema,
      mintB: RaydiumMintSchema,
      vault: z.object({ A: base58, B: base58 }),
    }),
  ),
});

export const OrcaPoolSchema = z.object({
  address: base58,
  tokenMintA: base58,
  tokenMintB: base58,
  tickSpacing: z.number().int().positive(),
  /** Hundredths of a basis point (400 = 4 bps). */
  feeRate: z.number().int().nonnegative(),
  tvlUsdc: numberish,
});
export const OrcaPoolsSchema = z.object({ data: z.array(z.unknown()) });

/** `PoolResponse` of the DLMM datapi: mints sit under `token_x` / `token_y`, fees under `pool_config`. */
export const MeteoraPoolSchema = z.object({
  address: base58,
  token_x: z.object({ address: base58 }),
  token_y: z.object({ address: base58 }),
  pool_config: z.object({
    bin_step: z.number().int().positive(),
    /** Percent, e.g. 0.2 for 20 bps. */
    base_fee_pct: z.number().nonnegative(),
  }),
  tvl: z.number().nonnegative(),
  is_blacklisted: z.boolean().optional(),
});
export const MeteoraPoolsSchema = z.object({ data: z.array(z.unknown()) });

export interface RaydiumPoolInfo {
  venue: 'raydium';
  poolId: string;
  programId: string;
  baseVault: string;
  quoteVault: string;
  baseDecimals: number;
  quoteDecimals: number;
  feeBps: number;
  tvlUsd: number;
}

export interface OrcaPoolInfo {
  venue: 'orca';
  address: string;
  tokenMintA: string;
  tokenMintB: string;
  /** True when token A is SOL (price from sqrtPrice is then USDC per SOL directly). */
  baseIsA: boolean;
  tickSpacing: number;
  feeBps: number;
  tvlUsd: number;
}

export interface MeteoraPoolInfo {
  venue: 'meteora';
  address: string;
  mintX: string;
  mintY: string;
  baseIsX: boolean;
  binStep: number;
  /** Base fee as listed by the API; the adapter prices with the on-chain base factor instead. */
  feeBps: number;
  tvlUsd: number;
}

export type PoolInfo = RaydiumPoolInfo | OrcaPoolInfo | MeteoraPoolInfo;

export interface PoolDiscoveryUrls {
  raydiumInfo?: string;
  raydiumKeys?: string;
  orca?: string;
  meteora?: string;
}

export interface PoolDiscoveryOptions {
  fetch?: FetchLike;
  clock?: Clock;
  logger?: Logger;
  random?: RandomFn;
  limiter?: RateLimiter;
  cacheTtlMs?: number;
  timeoutMs?: number;
  maxBytes?: number;
  urls?: PoolDiscoveryUrls;
}

interface CacheEntry<T> {
  value: T;
  ts: number;
}

/** Negative-cache entry: the last load failed and is not retried before `retryAt`. */
interface FailureEntry {
  error: Error;
  retryAt: number;
  count: number;
}

type PoolLoader = (signal?: AbortSignal) => Promise<PoolInfo>;

function isSolUsdcPair(a: string, b: string): boolean {
  return (
    (a === SOL.address && b === USDC_SOLANA.address) ||
    (a === USDC_SOLANA.address && b === SOL.address)
  );
}

/**
 * Cached pool lookups. A caller never waits for a REST host once a pool is known, and a failing
 * host is not asked again on every call:
 *
 * - a fresh entry (younger than the TTL) is returned as it is;
 * - an expired entry is returned immediately and refreshed in the background
 *   (stale-while-revalidate); if the refresh fails the entry stays;
 * - a failed load is negative-cached with a backoff (30 s, doubling per consecutive failure up to
 *   the TTL): until it elapses the stale entry is served, or the cached error is rethrown at once
 *   when there is no entry.
 */
export class PoolDiscovery {
  private readonly clock: Clock;
  private readonly logger: Logger;
  private readonly limiter: RateLimiter;
  private readonly ttlMs: number;
  private readonly cache = new Map<string, CacheEntry<PoolInfo>>();
  private readonly failures = new Map<string, FailureEntry>();
  private readonly invalidatedAt = new Map<string, number>();
  private readonly inflight = new Map<string, Promise<PoolInfo>>();

  constructor(private readonly options: PoolDiscoveryOptions = {}) {
    this.clock = options.clock ?? systemClock;
    this.logger = options.logger ?? noopLogger;
    // 2 req/s sustained; a burst of 4 covers the cold start (Raydium needs two calls).
    this.limiter = options.limiter ?? new RateLimiter(2, 4, this.clock);
    this.ttlMs = options.cacheTtlMs ?? DEFAULT_DISCOVERY_TTL_MS;
  }

  raydium(signal?: AbortSignal): Promise<RaydiumPoolInfo> {
    return this.cached('raydium', (s) => this.loadRaydium(s), signal) as Promise<RaydiumPoolInfo>;
  }

  orca(signal?: AbortSignal): Promise<OrcaPoolInfo> {
    return this.cached('orca', (s) => this.loadOrca(s), signal) as Promise<OrcaPoolInfo>;
  }

  meteora(signal?: AbortSignal): Promise<MeteoraPoolInfo> {
    return this.cached('meteora', (s) => this.loadMeteora(s), signal) as Promise<MeteoraPoolInfo>;
  }

  /**
   * Without a venue: forgets everything (tests). With a venue (a decoding mismatch suggests the
   * pool changed): marks its entry expired so the next lookup refreshes it in the background while
   * the entry keeps being served. Honoured at most once per venue per minute, so an error that
   * persists cannot turn every tick into a REST download.
   */
  invalidate(venue?: string): void {
    if (venue === undefined) {
      this.cache.clear();
      this.failures.clear();
      this.invalidatedAt.clear();
      return;
    }
    const now = this.clock.now();
    const last = this.invalidatedAt.get(venue);
    if (last !== undefined && now - last < DISCOVERY_INVALIDATE_MIN_INTERVAL_MS) return;
    this.invalidatedAt.set(venue, now);
    const hit = this.cache.get(venue);
    if (hit !== undefined) hit.ts = Number.NEGATIVE_INFINITY;
  }

  private cached(key: string, loader: PoolLoader, signal?: AbortSignal): Promise<PoolInfo> {
    const now = this.clock.now();
    const hit = this.cache.get(key);
    if (hit !== undefined && now - hit.ts <= this.ttlMs) return Promise.resolve(hit.value);
    const failure = this.failures.get(key);
    const backingOff = failure !== undefined && now < failure.retryAt;
    if (hit !== undefined) {
      // The failure is recorded and logged by load(); the stale entry is the answer either way.
      if (!backingOff) this.load(key, loader, signal).catch(() => undefined);
      return Promise.resolve(hit.value);
    }
    if (backingOff) return Promise.reject(failure.error);
    return this.load(key, loader, signal);
  }

  private load(key: string, loader: PoolLoader, signal?: AbortSignal): Promise<PoolInfo> {
    const pending = this.inflight.get(key);
    if (pending !== undefined) return pending;
    const task = (async () => {
      try {
        const value = await withRetry(() => loader(signal), {
          attempts: 3,
          baseMs: 500,
          capMs: 5_000,
          clock: this.clock,
          random: this.options.random,
          signal,
        });
        this.cache.set(key, { value, ts: this.clock.now() });
        this.failures.delete(key);
        return value;
      } catch (error) {
        // A cancelled load (adapter stopped) says nothing about the host.
        if (signal?.aborted !== true) this.recordFailure(key, error);
        throw error;
      } finally {
        this.inflight.delete(key);
      }
    })();
    this.inflight.set(key, task);
    return task;
  }

  private recordFailure(key: string, error: unknown): void {
    const count = (this.failures.get(key)?.count ?? 0) + 1;
    const backoffMs = Math.min(this.ttlMs, DISCOVERY_FAILURE_BACKOFF_MS * 2 ** (count - 1));
    const cause = error instanceof Error ? error : new FeedError(errorMessage(error));
    this.failures.set(key, { error: cause, retryAt: this.clock.now() + backoffMs, count });
    this.logger.warn(
      { venue: key, err: errorMessage(error), retryInMs: backoffMs, stale: this.cache.has(key) },
      'pool discovery failed',
    );
  }

  private async get<T>(
    url: string,
    host: string,
    schema: z.ZodType<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    await this.limiter.acquire(signal);
    return fetchJson(url, schema, {
      allowedHosts: [host],
      fetch: this.options.fetch,
      clock: this.clock,
      timeoutMs: this.options.timeoutMs ?? DEFAULT_DISCOVERY_TIMEOUT_MS,
      maxBytes: this.options.maxBytes ?? DEFAULT_DISCOVERY_MAX_BYTES,
      signal,
    });
  }

  private async loadRaydium(signal?: AbortSignal): Promise<RaydiumPoolInfo> {
    const infoUrl = this.options.urls?.raydiumInfo ?? RAYDIUM_POOL_INFO_URL;
    const info = await this.get(infoUrl, RAYDIUM_API_HOST, RaydiumPoolInfoSchema, signal);
    const pool = info.data.data[0];
    if (!info.success || pool === undefined) throw new FeedParseError('Raydium: no SOL/USDC pool');
    if (!isSolUsdcPair(pool.mintA.address, pool.mintB.address)) {
      throw new FeedParseError('Raydium: pool mints are not SOL/USDC');
    }
    const keysUrl = `${this.options.urls?.raydiumKeys ?? RAYDIUM_POOL_KEYS_URL}${pool.id}`;
    const keys = await this.get(keysUrl, RAYDIUM_API_HOST, RaydiumPoolKeysSchema, signal);
    const key = keys.data.find((k) => k.id === pool.id);
    if (!keys.success || key === undefined) throw new FeedParseError('Raydium: pool keys missing');
    const baseIsA = key.mintA.address === SOL.address;
    return {
      venue: 'raydium',
      poolId: pool.id,
      programId: key.programId,
      baseVault: baseIsA ? key.vault.A : key.vault.B,
      quoteVault: baseIsA ? key.vault.B : key.vault.A,
      baseDecimals: baseIsA ? key.mintA.decimals : key.mintB.decimals,
      quoteDecimals: baseIsA ? key.mintB.decimals : key.mintA.decimals,
      feeBps: pool.feeRate * 10_000,
      tvlUsd: pool.tvl,
    };
  }

  private async loadOrca(signal?: AbortSignal): Promise<OrcaPoolInfo> {
    const url = this.options.urls?.orca ?? ORCA_POOLS_URL;
    const body = await this.get(url, ORCA_API_HOST, OrcaPoolsSchema, signal);
    let best: OrcaPoolInfo | null = null;
    for (const raw of body.data) {
      const parsed = OrcaPoolSchema.safeParse(raw);
      if (!parsed.success) continue;
      const pool = parsed.data;
      if (!isSolUsdcPair(pool.tokenMintA, pool.tokenMintB)) continue;
      const tvlUsd = toNonNegativeNumber(pool.tvlUsdc, 'tvlUsdc');
      if (best === null || tvlUsd > best.tvlUsd) {
        best = {
          venue: 'orca',
          address: pool.address,
          tokenMintA: pool.tokenMintA,
          tokenMintB: pool.tokenMintB,
          baseIsA: pool.tokenMintA === SOL.address,
          tickSpacing: pool.tickSpacing,
          feeBps: pool.feeRate / 100,
          tvlUsd,
        };
      }
    }
    if (best === null) throw new FeedParseError('Orca: no SOL/USDC whirlpool in response');
    return best;
  }

  private async loadMeteora(signal?: AbortSignal): Promise<MeteoraPoolInfo> {
    const url = this.options.urls?.meteora ?? METEORA_POOLS_URL;
    const body = await this.get(url, METEORA_API_HOST, MeteoraPoolsSchema, signal);
    let best: MeteoraPoolInfo | null = null;
    for (const raw of body.data) {
      const parsed = MeteoraPoolSchema.safeParse(raw);
      if (!parsed.success) continue;
      const pool = parsed.data;
      const mintX = pool.token_x.address;
      const mintY = pool.token_y.address;
      // The mints are re-checked here: the server-side filter is a convenience, not a guarantee.
      if (pool.is_blacklisted === true || !isSolUsdcPair(mintX, mintY)) continue;
      if (best === null || pool.tvl > best.tvlUsd) {
        best = {
          venue: 'meteora',
          address: pool.address,
          mintX,
          mintY,
          baseIsX: mintX === SOL.address,
          binStep: pool.pool_config.bin_step,
          feeBps: pool.pool_config.base_fee_pct * 100,
          tvlUsd: pool.tvl,
        };
      }
    }
    if (best === null) throw new FeedParseError('Meteora: no SOL/USDC DLMM pool in response');
    return best;
  }
}
