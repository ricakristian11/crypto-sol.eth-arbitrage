import { SOL, USDC_SOLANA } from '@arb/core';
import { describe, expect, it } from 'vitest';
import { FeedParseError } from '../../errors.js';
import { createFakeClock } from '../../testing/fakeClock.js';
import { createFakeFetch, jsonResponse } from '../../testing/fakeFetch.js';
import { METEORA_POOLS_URL, MeteoraPoolSchema, PoolDiscovery } from './discovery.js';
import recordedMeteoraPools from './__fixtures__/meteora-pools.recorded.json' with { type: 'json' };
import {
  METEORA_POOL,
  ORCA_POOL,
  RAYDIUM_POOL_ID,
  RAYDIUM_VAULT_A,
  RAYDIUM_VAULT_B,
  discoveryRoutes,
  meteoraPool,
} from './discoveryFixtures.js';

const RAYDIUM_PROGRAM = '675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8';

describe('PoolDiscovery', () => {
  it('resolves the Raydium pool, mapping vaults to base/quote whatever the mint order', async () => {
    const fake = createFakeFetch(discoveryRoutes());
    const discovery = new PoolDiscovery({ fetch: fake.fetch, clock: createFakeClock() });
    const pool = await discovery.raydium();
    expect(pool).toEqual({
      venue: 'raydium',
      poolId: RAYDIUM_POOL_ID,
      programId: RAYDIUM_PROGRAM,
      baseVault: RAYDIUM_VAULT_B,
      quoteVault: RAYDIUM_VAULT_A,
      baseDecimals: 9,
      quoteDecimals: 6,
      feeBps: 25,
      tvlUsd: 20_000_000,
    });
    expect(fake.calls.map((c) => c.url.pathname)).toEqual(['/pools/info/mint', '/pools/key/ids']);
    expect(fake.calls[1]?.url.searchParams.get('ids')).toBe(RAYDIUM_POOL_ID);
  });

  it('picks the SOL/USDC Orca whirlpool with the highest TVL and skips malformed entries', async () => {
    const fake = createFakeFetch(discoveryRoutes());
    const discovery = new PoolDiscovery({ fetch: fake.fetch, clock: createFakeClock() });
    const pool = await discovery.orca();
    expect(pool).toEqual({
      venue: 'orca',
      address: ORCA_POOL,
      tokenMintA: SOL.address,
      tokenMintB: USDC_SOLANA.address,
      baseIsA: true,
      tickSpacing: 4,
      feeBps: 4,
      tvlUsd: 40_000_000.25,
    });
  });

  it('picks the SOL/USDC Meteora DLMM pool and converts the percent base fee to bps', async () => {
    const fake = createFakeFetch(discoveryRoutes());
    const discovery = new PoolDiscovery({ fetch: fake.fetch, clock: createFakeClock() });
    const pool = await discovery.meteora();
    // The deeper rows are skipped: blacklisted, not SOL/USDC, and the pre-datapi row shape.
    expect(pool).toEqual({
      venue: 'meteora',
      address: METEORA_POOL,
      mintX: SOL.address,
      mintY: USDC_SOLANA.address,
      baseIsX: true,
      binStep: 20,
      feeBps: 20,
      tvlUsd: 15_000_000.75,
    });
  });

  it('asks Meteora for the SOL/USDC pools only: the unfiltered list is paginated', async () => {
    const fake = createFakeFetch(discoveryRoutes());
    await new PoolDiscovery({ fetch: fake.fetch, clock: createFakeClock() }).meteora();
    const url = fake.calls[0]?.url;
    expect(url?.toString()).toBe(METEORA_POOLS_URL);
    expect(url?.host).toBe('dlmm.datapi.meteora.ag');
    expect(url?.pathname).toBe('/pools');
    expect(url?.searchParams.get('filter_by')).toBe(
      `token_x=${SOL.address} && token_y=${USDC_SOLANA.address} && is_blacklisted=false`,
    );
    expect(url?.searchParams.get('sort_by')).toBe('tvl:desc');
    expect(Number(url?.searchParams.get('page_size'))).toBeGreaterThanOrEqual(10);
  });

  it('reads a Meteora pool listed USDC-first as quote-in-X', async () => {
    const fake = createFakeFetch({
      ...discoveryRoutes(),
      'dlmm.datapi.meteora.ag/pools': () =>
        jsonResponse({
          data: [meteoraPool(METEORA_POOL, USDC_SOLANA.address, SOL.address, 100, 0.15, 131_592.5)],
        }),
    });
    const pool = await new PoolDiscovery({ fetch: fake.fetch, clock: createFakeClock() }).meteora();
    expect(pool).toMatchObject({
      mintX: USDC_SOLANA.address,
      mintY: SOL.address,
      baseIsX: false,
      binStep: 100,
      tvlUsd: 131_592.5,
    });
    expect(pool.feeBps).toBeCloseTo(15, 9);
  });

  it('parses a response recorded from the live Meteora API', async () => {
    // Captured from dlmm.datapi.meteora.ag with METEORA_POOLS_URL (page_size 5, first three rows kept).
    expect(recordedMeteoraPools.data).toHaveLength(3);
    for (const row of recordedMeteoraPools.data) {
      expect(MeteoraPoolSchema.safeParse(row).success).toBe(true);
    }
    const fake = createFakeFetch({
      'dlmm.datapi.meteora.ag/pools': () => jsonResponse(recordedMeteoraPools),
    });
    const pool = await new PoolDiscovery({ fetch: fake.fetch, clock: createFakeClock() }).meteora();
    expect(pool).toEqual({
      venue: 'meteora',
      address: 'BGm1tav58oGcsQJehL9WXBFXF7D27vZsKefj4xJKD5Y',
      mintX: SOL.address,
      mintY: USDC_SOLANA.address,
      baseIsX: true,
      binStep: 10,
      feeBps: 10,
      tvlUsd: 2424338.530215957,
    });
  });

  it('fails loudly when Meteora returns only rows it cannot use', async () => {
    const fake = createFakeFetch({
      'dlmm.datapi.meteora.ag/pools': () =>
        jsonResponse({
          data: [
            {
              address: METEORA_POOL,
              mint_x: SOL.address,
              mint_y: USDC_SOLANA.address,
              bin_step: 4,
            },
          ],
        }),
    });
    const clock = createFakeClock();
    const discovery = new PoolDiscovery({ fetch: fake.fetch, clock, random: () => 0 });
    const outcome = discovery.meteora().then(
      () => 'resolved',
      (error: unknown) => error,
    );
    await clock.advanceAsync(20_000, 500);
    const error = await outcome;
    expect(error).toBeInstanceOf(FeedParseError);
    expect((error as Error).message).toContain('no SOL/USDC DLMM pool');
  });

  it('caches for the TTL, refreshes afterwards and keeps a stale entry when the refresh fails', async () => {
    const clock = createFakeClock();
    const fake = createFakeFetch(discoveryRoutes());
    const discovery = new PoolDiscovery({
      fetch: fake.fetch,
      clock,
      cacheTtlMs: 60_000,
      random: () => 0,
    });
    await discovery.orca();
    await discovery.orca();
    expect(fake.calls).toHaveLength(1);
    clock.advance(60_001);
    await discovery.orca();
    expect(fake.calls).toHaveLength(2);
    fake.route('api.orca.so/v2/solana/pools', () => jsonResponse({ error: 'nope' }, 503));
    clock.advance(60_001);
    const pending = discovery.orca();
    await clock.advanceAsync(20_000, 500); // retries sleep on the fake clock
    const stale = await pending;
    expect(stale.address).toBe(ORCA_POOL);
    expect(fake.calls.length).toBeGreaterThan(2);
  });

  it('fails loudly when no SOL/USDC pool is present', async () => {
    const fake = createFakeFetch({
      ...discoveryRoutes(),
      'api.orca.so/v2/solana/pools': () => jsonResponse({ data: [] }),
    });
    const clock = createFakeClock();
    const discovery = new PoolDiscovery({ fetch: fake.fetch, clock, random: () => 0 });
    const outcome = discovery.orca().then(
      () => 'resolved',
      (error: unknown) => error,
    );
    await clock.advanceAsync(20_000, 500);
    expect(await outcome).toBeInstanceOf(FeedParseError);
  });
});
