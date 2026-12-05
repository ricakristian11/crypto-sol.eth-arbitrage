import { SOL, USDC_SOLANA } from '@arb/core';
import { z } from 'zod';
import { FeedParseError, errorMessage } from '../../errors.js';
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

function isSolUsdcPair(a: string, b: string): boolean {
  return (
    (a === SOL.address && b === USDC_SOLANA.address) ||
    (a === USDC_SOLANA.address && b === SOL.address)
  );
}

export class PoolDiscovery {
  private readonly clock: Clock;
  private readonly logger: Logger;
  private readonly limiter: RateLimiter;
  private readonly ttlMs: number;
  private readonly cache = new Map<string, CacheEntry<PoolInfo>>();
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

  /** Drops cached entries (tests, or after a decoding mismatch suggests the pool changed). */
  invalidate(venue?: string): void {
    if (venue === undefined) this.cache.clear();
    else this.cache.delete(venue);
  }

  private async cached(
    key: string,
    loader: (signal?: AbortSignal) => Promise<PoolInfo>,
    signal?: AbortSignal,
  ): Promise<PoolInfo> {
    const hit = this.cache.get(key);
    const now = this.clock.now();
    if (hit !== undefined && now - hit.ts <= this.ttlMs) return hit.value;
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
        return value;
      } catch (error) {
        if (hit !== undefined) {
          this.logger.warn(
            { venue: key, err: errorMessage(error) },
            'pool discovery failed, keeping stale entry',
          );
          return hit.value;
        }
        throw error;
      } finally {
        this.inflight.delete(key);
      }
    })();
    this.inflight.set(key, task);
    return task;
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
