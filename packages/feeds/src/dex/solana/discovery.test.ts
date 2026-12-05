import { SOL, USDC_SOLANA } from '@arb/core';
import { describe, expect, it } from 'vitest';
import { FeedHttpError, FeedParseError } from '../../errors.js';
import { createFakeClock, settle } from '../../testing/fakeClock.js';
import { createFakeFetch, jsonResponse, type FakeRoute } from '../../testing/fakeFetch.js';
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

/** A REST host that accepts the request and never answers (the request only ends when aborted). */
const hang: FakeRoute = (_url, init) =>
  new Promise<Response>((_resolve, reject) => {
    init.signal.addEventListener(
      'abort',
      () => {
        reject(new Error('aborted'));
      },
      { once: true },
    );
  });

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
    await discovery.orca(); // the expired entry is served at once and refreshed in the background
    await settle();
    expect(fake.calls).toHaveLength(2);
    await discovery.orca();
    expect(fake.calls).toHaveLength(2); // fresh again
    fake.route('api.orca.so/v2/solana/pools', () => jsonResponse({ error: 'nope' }, 503));
    clock.advance(60_001);
    const pending = discovery.orca();
    await clock.advanceAsync(20_000, 500); // retries sleep on the fake clock
    const stale = await pending;
    expect(stale.address).toBe(ORCA_POOL);
    expect(fake.calls.length).toBeGreaterThan(2);
  });

  it('negative-caches a failed load: the host is not asked again before the backoff elapses', async () => {
    const clock = createFakeClock();
    const routes = discoveryRoutes();
    const fake = createFakeFetch({
      ...routes,
      'api.orca.so/v2/solana/pools': () => jsonResponse({ error: 'nope' }, 503),
    });
    const discovery = new PoolDiscovery({ fetch: fake.fetch, clock, random: () => 0 });
    const outcome = (): Promise<unknown> =>
      discovery.orca().then(
        (pool) => pool,
        (error: unknown) => error,
      );
    const first = outcome();
    await clock.advanceAsync(1_000, 100);
    const error = await first;
    expect(error).toBeInstanceOf(FeedHttpError);
    expect(fake.calls).toHaveLength(3); // one load = three attempts
    // 28 lookups in the next 28 s (one per adapter tick): the cached error, no request.
    for (let t = 0; t < 28; t += 1) {
      clock.advance(1_000);
      expect(await outcome()).toBe(error);
    }
    expect(fake.calls).toHaveLength(3);
    // 30 s after the failure the host is tried again; the backoff then doubles to 60 s.
    clock.advance(2_000);
    const second = outcome();
    await clock.advanceAsync(1_000, 100);
    expect(await second).toBeInstanceOf(FeedHttpError);
    expect(fake.calls).toHaveLength(6);
    clock.advance(45_000);
    expect(await outcome()).toBeInstanceOf(FeedHttpError);
    expect(fake.calls).toHaveLength(6);
    // The host recovers: the next load after the backoff succeeds and clears the failure.
    fake.route('api.orca.so/v2/solana/pools', routes['api.orca.so/v2/solana/pools'] ?? hang);
    clock.advance(15_000);
    expect(await outcome()).toMatchObject({ venue: 'orca', address: ORCA_POOL });
    expect(fake.calls).toHaveLength(7);
  });

  it('serves an expired entry immediately while the refresh hangs, and backs off when it fails', async () => {
    const clock = createFakeClock();
    const routes = discoveryRoutes();
    const fake = createFakeFetch(routes);
    const discovery = new PoolDiscovery({
      fetch: fake.fetch,
      clock,
      cacheTtlMs: 60_000,
      random: () => 0,
    });
    await discovery.orca();
    fake.route('api.orca.so/v2/solana/pools', hang);
    clock.advance(60_001);
    // No clock movement between the call and its result: the caller does not wait for the host.
    expect((await discovery.orca()).address).toBe(ORCA_POOL);
    await settle(2);
    expect(fake.calls).toHaveLength(2); // the background refresh is in flight
    expect((await discovery.orca()).address).toBe(ORCA_POOL);
    expect(fake.calls).toHaveLength(2); // and is not started twice
    await clock.advanceAsync(46_000, 500); // 3 attempts x 15 s timeout
    expect(fake.calls).toHaveLength(4);
    for (let t = 0; t < 28; t += 1) {
      clock.advance(1_000);
      expect((await discovery.orca()).address).toBe(ORCA_POOL);
    }
    await settle(2);
    expect(fake.calls).toHaveLength(4); // backing off: stale entry, no request
    fake.route('api.orca.so/v2/solana/pools', routes['api.orca.so/v2/solana/pools'] ?? hang);
    clock.advance(3_000);
    expect((await discovery.orca()).address).toBe(ORCA_POOL);
    await settle();
    expect(fake.calls).toHaveLength(5);
    clock.advance(30_000);
    await discovery.orca();
    await settle(2);
    expect(fake.calls).toHaveLength(5); // refreshed: fresh for another TTL
  });

  it('honours invalidate(venue) at most once per minute and keeps serving the entry', async () => {
    const clock = createFakeClock();
    const fake = createFakeFetch(discoveryRoutes());
    const discovery = new PoolDiscovery({ fetch: fake.fetch, clock, random: () => 0 });
    await discovery.orca();
    for (let t = 0; t < 90; t += 1) {
      discovery.invalidate('orca');
      expect((await discovery.orca()).address).toBe(ORCA_POOL);
      await settle(3);
      clock.advance(1_000);
    }
    expect(fake.calls).toHaveLength(3); // first load, re-download at t = 0 and at t = 60 s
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
