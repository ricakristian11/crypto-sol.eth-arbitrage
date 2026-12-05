import {
  DEX_LP_FEE_BPS,
  SOL,
  USDC_SOLANA,
  getVenue,
  networkFeeUsdFor,
  type VenueQuote,
} from '@arb/core';
import type { RpcTransport } from '@solana/kit';
import { describe, expect, it } from 'vitest';
import { RateLimiter } from '../../util/rateLimiter.js';
import { createFakeClock, settle, type FakeClock } from '../../testing/fakeClock.js';
import {
  createFakeFetch,
  jsonResponse,
  type FakeFetch,
  type FakeRoute,
} from '../../testing/fakeFetch.js';
import { createRecordingSink } from '../../testing/fakeSink.js';
import { PoolDiscovery } from './discovery.js';
import {
  METEORA_POOL,
  ORCA_POOL,
  RAYDIUM_VAULT_A,
  RAYDIUM_VAULT_B,
  discoveryRoutes,
} from './discoveryFixtures.js';
import {
  activeIdForPrice,
  encodeLbPair,
  encodeSplTokenAccount,
  encodeWhirlpool,
  sqrtPriceX64,
  toBase64,
} from './encoders.js';
import { SolanaOnchainAdapter } from './onchain.js';
import { createSolanaRpcClient } from './rpc.js';
import { SolanaDexShared } from './shared.js';

interface JsonRpcRequest {
  id: number | string;
  method: string;
  params?: unknown;
}

interface FakeChain {
  transport: RpcTransport;
  requests: JsonRpcRequest[];
  accounts: Map<string, Uint8Array>;
  fees: number[];
  fail: Error | null;
  /** Number of upcoming requests that are accepted and never answered. */
  stall: number;
  /** Abort signals of the stalled requests, to check that a timed-out attempt is cancelled. */
  stalled: (AbortSignal | undefined)[];
}

/**
 * Fake JSON-RPC transport for `@solana/kit`: answers getMultipleAccounts with base64 account data
 * and getRecentPrioritizationFees with numbers, so kit's real request building, base64 decoding and
 * bigint up-casting run in the test. Account bytes are synthetic (live RPC is blocked here).
 */
function createFakeChain(): FakeChain {
  const chain: FakeChain = {
    requests: [],
    accounts: new Map(),
    fees: [1_000, 5_000, 20_000, 100_000, 25_000],
    fail: null,
    stall: 0,
    stalled: [],
    transport: <T>({ payload, signal }: { payload: unknown; signal?: AbortSignal }): Promise<T> => {
      const request = payload as JsonRpcRequest;
      chain.requests.push(request);
      if (chain.fail !== null) return Promise.reject(chain.fail);
      if (chain.stall > 0) {
        chain.stall -= 1;
        chain.stalled.push(signal);
        return new Promise<T>(() => undefined);
      }
      let result: unknown;
      switch (request.method) {
        case 'getMultipleAccounts': {
          const [addresses] = request.params as [string[], unknown];
          result = {
            context: { slot: 1 },
            value: addresses.map((a) => {
              const data = chain.accounts.get(a);
              return data === undefined
                ? null
                : {
                    data: [toBase64(data), 'base64'],
                    executable: false,
                    lamports: 1,
                    owner: 'x',
                    rentEpoch: 0,
                    space: data.length,
                  };
            }),
          };
          break;
        }
        case 'getRecentPrioritizationFees':
          result = chain.fees.map((prioritizationFee, i) => ({ prioritizationFee, slot: 100 + i }));
          break;
        default:
          return Promise.reject(new Error(`unexpected method ${request.method}`));
      }
      return Promise.resolve({ jsonrpc: '2.0', id: request.id, result } as T);
    },
  };
  return chain;
}

function seedAccounts(chain: FakeChain): void {
  // Raydium: 1 000 SOL / 150 000 USDC → mid 150 (quote vault is vault A per the discovery fixture)
  chain.accounts.set(RAYDIUM_VAULT_B, encodeSplTokenAccount(1_000n * 10n ** 9n));
  chain.accounts.set(RAYDIUM_VAULT_A, encodeSplTokenAccount(150_000n * 10n ** 6n));
  chain.accounts.set(
    ORCA_POOL,
    encodeWhirlpool({
      sqrtPrice: sqrtPriceX64(151, SOL.decimals, USDC_SOLANA.decimals),
      feeRate: 400,
      tickSpacing: 4,
      tokenMintA: SOL.address,
      tokenMintB: USDC_SOLANA.address,
    }),
  );
  chain.accounts.set(
    METEORA_POOL,
    encodeLbPair({
      activeId: activeIdForPrice(149.5, 20, SOL.decimals, USDC_SOLANA.decimals),
      binStep: 20,
      baseFactor: 10_000,
      tokenXMint: SOL.address,
      tokenYMint: USDC_SOLANA.address,
    }),
  );
}

interface Setup {
  clock: FakeClock;
  chain: FakeChain;
  shared: SolanaDexShared;
  adapter: SolanaOnchainAdapter;
  rest: FakeFetch;
}

const METEORA_ROUTE = 'dlmm.datapi.meteora.ag/pools';

/** A REST host that accepts the request and never answers (the request only ends when aborted). */
const hangingRoute: FakeRoute = (_url, init) =>
  new Promise<Response>((_resolve, reject) => {
    init.signal.addEventListener(
      'abort',
      () => {
        reject(new Error('aborted'));
      },
      { once: true },
    );
  });

/** Largest gap (ms) between consecutive quotes of `venue`, counting from `from` and up to `to`. */
function maxQuoteGapMs(
  quotes: readonly VenueQuote[],
  venue: string,
  from: number,
  to: number,
): number {
  let last = from;
  let gap = 0;
  for (const quote of quotes) {
    if (quote.venue !== venue) continue;
    gap = Math.max(gap, quote.ts - last);
    last = quote.ts;
  }
  return Math.max(gap, to - last);
}

function setup(
  overrides: Partial<ConstructorParameters<typeof SolanaOnchainAdapter>[0]> = {},
  discovery: { routes?: Record<string, FakeRoute>; cacheTtlMs?: number } = {},
): Setup {
  const clock = createFakeClock();
  const chain = createFakeChain();
  seedAccounts(chain);
  const shared = new SolanaDexShared();
  const rest = createFakeFetch({ ...discoveryRoutes(), ...discovery.routes });
  const adapter = new SolanaOnchainAdapter({
    rpc: createSolanaRpcClient({ transport: chain.transport }),
    discovery: new PoolDiscovery({
      fetch: rest.fetch,
      clock,
      limiter: new RateLimiter(1_000, 100, clock),
      cacheTtlMs: discovery.cacheTtlMs,
      random: () => 0,
    }),
    notionalUsd: 1_000,
    pollMs: 1_000,
    feeRefreshMs: 10_000,
    shared,
    clock,
    random: () => 0,
    ...overrides,
  });
  return { clock, chain, shared, adapter, rest };
}

describe('SolanaOnchainAdapter', () => {
  it('reads all pools in one getMultipleAccounts per tick and emits live quotes with network fees', async () => {
    const { clock, chain, shared, adapter } = setup();
    const sink = createRecordingSink();
    await adapter.start(sink);
    await settle();
    expect(chain.requests.map((r) => r.method)).toEqual([
      'getRecentPrioritizationFees',
      'getMultipleAccounts',
    ]);
    const [, accountsRequest] = chain.requests;
    expect(accountsRequest?.params).toEqual([
      [RAYDIUM_VAULT_B, RAYDIUM_VAULT_A, ORCA_POOL, METEORA_POOL],
      { commitment: 'confirmed', encoding: 'base64' },
    ]);
    expect(sink.fees).toHaveLength(1);
    expect(sink.fees[0]).toMatchObject({
      chain: 'solana',
      cuPriceMicroLamports: 25_000n,
      baseFeeLamports: 5_000n,
    });
    expect(sink.quotes.map((q) => q.venue)).toEqual(['raydium', 'orca', 'meteora']);
    const raydium = sink.latest('raydium');
    expect(raydium).toMatchObject({
      chain: 'solana',
      pair: 'SOL/USDC',
      source: 'live',
      ts: clock.now(),
    });
    expect(raydium?.mid).toBeCloseTo(150, 9);
    expect(raydium?.fee.lpOrTakerBps).toBe(25);
    expect(raydium?.buyPrice).toBeGreaterThan(150 * 1.0025);
    expect(raydium?.sellPrice).toBeLessThan(150 * 0.9975);
    const expectedFeeUsd = networkFeeUsdFor(
      getVenue('solana', 'raydium'),
      sink.fees[0]!,
      raydium!.mid,
    );
    expect(raydium?.fee.networkFeeUsd).toBeCloseTo(expectedFeeUsd, 12);
    expect(expectedFeeUsd).toBeCloseTo(
      ((5_000 + Math.ceil((60_000 * 25_000) / 1e6)) / 1e9) * 150,
      12,
    );
    expect(sink.latest('orca')?.mid).toBeCloseTo(151, 6);
    expect(sink.latest('orca')?.fee.lpOrTakerBps).toBe(4);
    expect(Math.abs(sink.latest('meteora')!.mid / 149.5 - 1)).toBeLessThan(0.002);
    expect(sink.latest('meteora')?.fee.lpOrTakerBps).toBe(DEX_LP_FEE_BPS.meteora);
    expect(shared.getMid('orca')).toBeCloseTo(151, 6);
    expect(sink.lastStatus()).toMatchObject({
      id: 'solana-onchain',
      health: 'live',
      source: 'live',
    });

    await clock.advanceAsync(1_000, 100);
    expect(chain.requests.filter((r) => r.method === 'getMultipleAccounts')).toHaveLength(2);
    expect(chain.requests.filter((r) => r.method === 'getRecentPrioritizationFees')).toHaveLength(
      1,
    );
    await clock.advanceAsync(10_000, 500);
    expect(chain.requests.filter((r) => r.method === 'getRecentPrioritizationFees')).toHaveLength(
      2,
    );
    await adapter.stop();
    const before = chain.requests.length;
    await clock.advanceAsync(5_000, 500);
    expect(chain.requests.length).toBe(before);
    expect(sink.lastStatus()?.health).toBe('down');
  });

  it('uses a fresh Jupiter override instead of the constant-product estimate', async () => {
    const { clock, shared, adapter } = setup({ overrideMaxAgeMs: 5_000 });
    const sink = createRecordingSink();
    shared.setOverride('orca', {
      amounts: {
        amountInBuy: 1_000n * 10n ** 6n,
        amountOutBuy: 6_600_000_000n, // 6.6 SOL for $1 000 → 151.515 effective buy
        amountInSell: 6_622_516_556n,
        amountOutSell: 998_000_000n, // $998 for 6.6225 SOL → 150.70 effective sell
      },
      mid: 151,
      ts: clock.now(),
      latencyMs: 80,
    });
    await adapter.start(sink);
    await settle();
    const orca = sink.latest('orca');
    // The override is rescaled from its capture mid (151) to the decoded pool mid (151 ± 1e-7).
    expect(orca?.buyPrice).toBeCloseTo(1_000 / 6.6, 5);
    expect(orca?.sellPrice).toBeCloseTo(998 / 6.622516556, 5);
    expect(orca?.mid).toBeCloseTo(151, 6);
    expect(orca?.latencyMs).toBe(80);
    expect(adapter.stats.overrides).toBe(1);
    await clock.advanceAsync(6_000, 1_000);
    await settle();
    expect(sink.latest('orca')?.latencyMs).toBeUndefined();
    await adapter.stop();
  });

  it('follows the live pool price while a Jupiter override is still fresh', async () => {
    const { clock, chain, shared, adapter } = setup({ overrideMaxAgeMs: 15_000 });
    const sink = createRecordingSink();
    // Override captured at the Raydium mid of 150: 25 bps fee + ~5 bps impact each way.
    shared.setOverride('raydium', {
      amounts: {
        amountInBuy: 1_000n * 10n ** 6n,
        amountOutBuy: 6_646_666_667n, // $1 000 → 6.6467 SOL: 150.45 effective buy
        amountInSell: 6_666_666_667n,
        amountOutSell: 997_000_000n, // 6.6667 SOL → $997: 149.55 effective sell
      },
      mid: 150,
      ts: clock.now(),
      latencyMs: 90,
    });
    await adapter.start(sink);
    await settle();
    const before = sink.latest('raydium');
    expect(before?.mid).toBeCloseTo(150, 9);
    expect(before?.buyPrice).toBeCloseTo(1_000 / 6.646666667, 6);
    // The pool moves +1.2 % 12 s later; the override is still inside its 15 s window.
    chain.accounts.set(RAYDIUM_VAULT_A, encodeSplTokenAccount(151_800n * 10n ** 6n));
    await clock.advanceAsync(12_000, 1_000);
    await settle();
    const after = sink.latest('raydium');
    expect(after?.ts).toBe(clock.now());
    expect(after?.mid).toBeCloseTo(151.8, 9);
    expect(after?.latencyMs).toBe(90); // still the override, not the constant-product estimate
    // Effective prices moved with the pool: no AMM quotes a buy below its own mid.
    expect(after?.buyPrice).toBeGreaterThan(151.8);
    expect(after?.sellPrice).toBeLessThan(151.8);
    expect(after!.buyPrice / after!.mid).toBeCloseTo(before!.buyPrice / before!.mid, 6);
    expect(after!.sellPrice / after!.mid).toBeCloseTo(before!.sellPrice / before!.mid, 6);
    expect(after?.fee.impactBps).toBeCloseTo(before!.fee.impactBps, 3);
    await adapter.stop();
  });

  it('reports RPC failure as down, keeps polling and recovers', async () => {
    const { clock, chain, adapter } = setup();
    const sink = createRecordingSink();
    chain.fail = new Error('rpc unavailable');
    await adapter.start(sink);
    await clock.advanceAsync(5_000, 250);
    expect(sink.quotes).toHaveLength(0);
    expect(sink.lastStatus()).toMatchObject({ health: 'down' });
    expect(sink.lastStatus()?.message).toContain('rpc unavailable');
    chain.fail = null;
    await clock.advanceAsync(2_000, 250);
    expect(sink.quotes.length).toBeGreaterThan(0);
    expect(sink.lastStatus()?.health).toBe('live');
    await adapter.stop();
  });

  it('bounds a stalled RPC response on the clock and recovers on the retry', async () => {
    const { clock, chain, adapter } = setup();
    const sink = createRecordingSink();
    const methods = (): string[] => chain.requests.map((r) => r.method);
    chain.stall = 1; // the first request (priority fees) is accepted and never answered
    await adapter.start(sink);
    await clock.advanceAsync(4_500, 250);
    expect(methods()).toEqual(['getRecentPrioritizationFees']);
    expect(sink.quotes).toHaveLength(0);
    await clock.advanceAsync(1_000, 250); // 5 s: the attempt times out and is retried at once
    expect(chain.stalled[0]?.aborted).toBe(true);
    expect(methods()).toEqual([
      'getRecentPrioritizationFees',
      'getRecentPrioritizationFees',
      'getMultipleAccounts',
    ]);
    expect(sink.quotes.map((q) => q.venue)).toEqual(['raydium', 'orca', 'meteora']);
    expect(sink.lastStatus()?.health).toBe('live');
    // The same bound applies to the account read of a later tick.
    chain.stall = 1;
    await clock.advanceAsync(4_500, 250);
    expect(chain.stalled).toHaveLength(2);
    expect(sink.quotes).toHaveLength(3);
    await clock.advanceAsync(2_500, 250);
    expect(chain.stalled[1]?.aborted).toBe(true);
    expect(sink.quotes.length).toBeGreaterThanOrEqual(6);
    expect(sink.lastStatus()?.health).toBe('live');
    await adapter.stop();
  });

  it('reports a node that never answers as down with a timeout message', async () => {
    const { clock, chain, adapter } = setup();
    const sink = createRecordingSink();
    chain.stall = Number.POSITIVE_INFINITY;
    await adapter.start(sink);
    await clock.advanceAsync(16_000, 250); // 3 attempts x 5 s
    expect(sink.lastStatus()).toMatchObject({ health: 'down' });
    expect(sink.lastStatus()?.message).toContain('timeout after 5000 ms');
    expect(chain.requests.length).toBeGreaterThanOrEqual(3);
    await adapter.stop();
  });

  it('skips a pool whose account cannot be decoded and invalidates its discovery entry', async () => {
    const { chain, adapter } = setup();
    chain.accounts.set(ORCA_POOL, new Uint8Array(653)); // zeroed: wrong discriminator
    const sink = createRecordingSink();
    await adapter.start(sink);
    await settle();
    expect(sink.quotes.map((q) => q.venue)).toEqual(['raydium', 'meteora']);
    expect(sink.lastStatus()?.health).toBe('live');
    await adapter.stop();
  });

  it('keeps quoting the other venues every pollMs while one discovery host hangs from boot', async () => {
    const { clock, adapter, rest } = setup({}, { routes: { [METEORA_ROUTE]: hangingRoute } });
    const sink = createRecordingSink();
    const start = clock.now();
    await adapter.start(sink);
    await clock.advanceAsync(180_000, 250);
    // The first read waits for discovery at most discoveryWaitMs (2 s), then one tick per second.
    for (const venue of ['raydium', 'orca']) {
      expect(sink.quotes.find((q) => q.venue === venue)?.ts).toBeLessThanOrEqual(start + 2_250);
      expect(maxQuoteGapMs(sink.quotes, venue, start + 2_250, clock.now())).toBeLessThanOrEqual(
        1_500,
      );
    }
    expect(sink.quotes.some((q) => q.venue === 'meteora')).toBe(false);
    expect(sink.lastStatus()?.health).toBe('live');
    // 3 attempts x 15 s, then a 30 s and a 60 s backoff: the hanging host is not asked every tick.
    const asked = rest.calls.filter((c) => c.url.host === 'dlmm.datapi.meteora.ag');
    expect(asked.length).toBeGreaterThanOrEqual(3);
    expect(asked.length).toBeLessThanOrEqual(7);
    await adapter.stop();
  });

  it('keeps every venue ticking, the stale one included, when its discovery host hangs after the TTL', async () => {
    const { clock, adapter, rest } = setup({}, { cacheTtlMs: 60_000 });
    const sink = createRecordingSink();
    const start = clock.now();
    await adapter.start(sink);
    await clock.advanceAsync(30_000, 250);
    rest.route(METEORA_ROUTE, hangingRoute);
    await clock.advanceAsync(150_000, 250);
    for (const venue of ['raydium', 'orca', 'meteora']) {
      expect(maxQuoteGapMs(sink.quotes, venue, start, clock.now())).toBeLessThanOrEqual(1_500);
    }
    await adapter.stop();
  });

  it('does not hammer a discovery host that fails fast', async () => {
    const { clock, adapter, rest } = setup(
      {},
      { routes: { [METEORA_ROUTE]: () => jsonResponse({ error: 'unavailable' }, 503) } },
    );
    const sink = createRecordingSink();
    const start = clock.now();
    await adapter.start(sink);
    await clock.advanceAsync(120_000, 250);
    expect(maxQuoteGapMs(sink.quotes, 'raydium', start, clock.now())).toBeLessThanOrEqual(1_500);
    // Loads at t = 0, 30 s and 90 s (backoff 30 s, then 60 s), three attempts each.
    const asked = rest.calls.filter((c) => c.url.host === 'dlmm.datapi.meteora.ag');
    expect(asked).toHaveLength(9);
    await adapter.stop();
  });

  it('re-downloads a pool whose account stops decoding at most once per minute', async () => {
    const { clock, chain, adapter, rest } = setup();
    chain.accounts.set(ORCA_POOL, new Uint8Array(653)); // zeroed: wrong discriminator
    const sink = createRecordingSink();
    const start = clock.now();
    await adapter.start(sink);
    await clock.advanceAsync(120_000, 250);
    expect(maxQuoteGapMs(sink.quotes, 'raydium', start, clock.now())).toBeLessThanOrEqual(1_500);
    expect(sink.quotes.some((q) => q.venue === 'orca')).toBe(false);
    const asked = rest.calls.filter((c) => c.url.host === 'api.orca.so');
    expect(asked.length).toBeGreaterThanOrEqual(2);
    expect(asked.length).toBeLessThanOrEqual(4);
    await adapter.stop();
  });
});
