import { SOL, USDC_SOLANA } from '@arb/core';
import { describe, expect, it } from 'vitest';
import { FeedParseError } from '../../errors.js';
import { createFakeClock } from '../../testing/fakeClock.js';
import { createFakeFetch, jsonResponse } from '../../testing/fakeFetch.js';
import { PoolDiscovery } from './discovery.js';
import {
  METEORA_POOL,
  ORCA_POOL,
  RAYDIUM_POOL_ID,
  RAYDIUM_VAULT_A,
  RAYDIUM_VAULT_B,
  discoveryRoutes,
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
