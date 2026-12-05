import { SOL, USDC_SOLANA } from '@arb/core';
import { describe, expect, it } from 'vitest';
import { FeedManager } from '../../manager.js';
import { createAdaptersFor, parseFeedsConfig } from '../../registry.js';
import { RateLimiter } from '../../util/rateLimiter.js';
import { createFakeClock } from '../../testing/fakeClock.js';
import { createFakeFetch, jsonResponse, type FakeFetch } from '../../testing/fakeFetch.js';
import { createRecordingSink } from '../../testing/fakeSink.js';
import { noopLogger } from '../../types.js';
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
import {
  JUPITER_DEX_LABELS,
  JUPITER_DEX_PROGRAM_IDS,
  JupiterAdapter,
  jupiterCycleMs,
  jupiterQuoteV1Url,
} from './jupiter.js';
import type { SolanaRpcLike } from './rpc.js';
import { SolanaDexShared } from './shared.js';

const MID = 150;

function routePlan(label: string): object[] {
  return [
    {
      swapInfo: {
        ammKey: '58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2',
        label,
        inputMint: SOL.address,
        outputMint: USDC_SOLANA.address,
        inAmount: '1',
        outAmount: '1',
        feeAmount: '0',
        feeMint: SOL.address,
      },
      percent: 100,
    },
  ];
}

/**
 * Bodies in the v1 `quote` and v2 `order` shapes with synthetic amounts. The label map carries the
 * entries api.jup.ag served on 2026-12-05 for the three programs, plus two neighbours that must not
 * be picked up by name ('Orca V2', 'Raydium CLMM').
 */
function jupiterRoutes(fake: FakeFetch, labelOverride: Partial<Record<string, string>> = {}): void {
  fake.route('api.jup.ag/swap/v1/program-id-to-label', () =>
    jsonResponse({
      '675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8': 'Raydium',
      whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc: 'Whirlpool',
      LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo: 'Meteora DLMM',
      '9W959DqEETiGZocYWCQPaJ6sBmUzgfxXfqGeTEdp3aQP': 'Orca V2',
      CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK: 'Raydium CLMM',
    }),
  );
  const quote = (url: URL, label?: string): Response => {
    const inputMint = url.searchParams.get('inputMint');
    const amount = BigInt(url.searchParams.get('amount') ?? '0');
    const buy = inputMint === USDC_SOLANA.address;
    // buy: USDC in → SOL out at mid × 1.001 ; sell: SOL in → USDC out at mid × 0.999
    const outAmount = buy
      ? (amount * 10n ** 9n * 1_000n) / (BigInt(MID) * 10n ** 6n * 1_001n)
      : (amount * BigInt(MID) * 999n * 10n ** 6n) / (10n ** 9n * 1_000n);
    const base = {
      inputMint,
      inAmount: amount.toString(),
      outputMint: buy ? SOL.address : USDC_SOLANA.address,
      outAmount: outAmount.toString(),
      otherAmountThreshold: outAmount.toString(),
      swapMode: 'ExactIn',
      slippageBps: 50,
      contextSlot: 1,
    };
    if (label === undefined) {
      return jsonResponse({
        ...base,
        mode: 'manual',
        priceImpact: 0.0012,
        routePlan: routePlan('Meteora DLMM'),
        router: 'metis',
      });
    }
    return jsonResponse({
      ...base,
      priceImpactPct: '0.0012',
      routePlan: routePlan(labelOverride[label] ?? label),
    });
  };
  fake.route('api.jup.ag/swap/v2/order', (url) => quote(url));
  fake.route('api.jup.ag/swap/v1/quote', (url) => quote(url, url.searchParams.get('dexes') ?? ''));
}

describe('JupiterAdapter', () => {
  it('builds the documented quote URL', () => {
    const url = new URL(
      jupiterQuoteV1Url('https://api.jup.ag', 'in', 'out', 123n, 50, 'Meteora DLMM'),
    );
    expect(url.pathname).toBe('/swap/v1/quote');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      inputMint: 'in',
      outputMint: 'out',
      amount: '123',
      slippageBps: '50',
      onlyDirectRoutes: 'true',
      dexes: 'Meteora DLMM',
    });
  });

  it('polls the aggregator and every DEX in both directions, emits a jupiter quote and stores overrides', async () => {
    const clock = createFakeClock();
    const fake = createFakeFetch();
    jupiterRoutes(fake);
    const shared = new SolanaDexShared();
    shared.setMid('orca', MID, clock.now());
    shared.feeState = {
      chain: 'solana',
      ts: clock.now(),
      cuPriceMicroLamports: 20_000n,
      baseFeeLamports: 5_000n,
      jitoTipLamports: 0n,
    };
    const adapter = new JupiterAdapter({
      notionalUsd: 1_000,
      shared,
      apiKey: 'test-key',
      pollMs: 4_000,
      fetch: fake.fetch,
      clock,
      limiter: new RateLimiter(1_000, 100, clock),
    });
    const sink = createRecordingSink();
    await adapter.start(sink);
    await clock.advanceAsync(100, 10);
    const paths = fake.calls.map((c) => c.url.pathname);
    expect(paths[0]).toBe('/swap/v1/program-id-to-label');
    expect(paths.filter((p) => p === '/swap/v2/order')).toHaveLength(2);
    expect(paths.filter((p) => p === '/swap/v1/quote')).toHaveLength(6);
    expect(fake.calls.every((c) => c.init.headers['x-api-key'] === 'test-key')).toBe(true);
    expect(fake.calls.every((c) => c.url.host === 'api.jup.ag')).toBe(true);
    const dexCalls = fake.calls.filter((c) => c.url.pathname === '/swap/v1/quote');
    expect(dexCalls.map((c) => c.url.searchParams.get('dexes'))).toEqual([
      JUPITER_DEX_LABELS.raydium,
      JUPITER_DEX_LABELS.raydium,
      JUPITER_DEX_LABELS.orca,
      JUPITER_DEX_LABELS.orca,
      JUPITER_DEX_LABELS.meteora,
      JUPITER_DEX_LABELS.meteora,
    ]);
    expect(dexCalls[0]?.url.searchParams.get('onlyDirectRoutes')).toBe('true');
    expect(dexCalls[0]?.url.searchParams.get('amount')).toBe('1000000000'); // $1 000 in USDC units
    expect(dexCalls[1]?.url.searchParams.get('amount')).toBe(
      ((10n ** 9n * 1_000n) / BigInt(MID)).toString(),
    );

    const quote = sink.latest('jupiter');
    expect(quote).toMatchObject({
      venue: 'jupiter',
      chain: 'solana',
      pair: 'SOL/USDC',
      source: 'live',
    });
    expect(quote?.buyPrice).toBeCloseTo(MID * 1.001, 3);
    expect(quote?.sellPrice).toBeCloseTo(MID * 0.999, 3);
    expect(quote?.fee.lpOrTakerBps).toBe(0);
    expect(quote?.fee.networkFeeUsd).toBeGreaterThan(0);
    expect(quote?.fee.impactBps).toBeCloseTo(10, 1);
    for (const venue of ['raydium', 'orca', 'meteora']) {
      const override = shared.getOverride(venue, clock.now(), 10_000);
      expect(override?.amounts.amountInBuy).toBe(1_000_000_000n);
      expect(override?.amounts.amountOutSell).toBeGreaterThan(0n);
    }
    expect(adapter.stats).toMatchObject({ requests: 9, failures: 0, quotes: 1, overrides: 3 });
    expect(sink.lastStatus()?.health).toBe('live');

    const before = fake.calls.length;
    await clock.advanceAsync(4_000, 200);
    expect(fake.calls.length).toBeGreaterThan(before);
    await adapter.stop();
    const after = fake.calls.length;
    await clock.advanceAsync(10_000, 500);
    expect(fake.calls.length).toBe(after);
  });

  it('drops a per-DEX quote that Jupiter routed through another DEX and survives HTTP errors', async () => {
    const clock = createFakeClock();
    const fake = createFakeFetch();
    jupiterRoutes(fake, { [JUPITER_DEX_LABELS.orca]: 'Raydium' });
    fake.route('api.jup.ag/swap/v1/program-id-to-label', () =>
      jsonResponse({ error: 'rate limited' }, 429),
    );
    const shared = new SolanaDexShared();
    const adapter = new JupiterAdapter({
      notionalUsd: 1_000,
      shared,
      pollMs: 1_000,
      fetch: fake.fetch,
      clock,
      random: () => 0,
      limiter: new RateLimiter(1_000, 100, clock),
    });
    const sink = createRecordingSink();
    await adapter.start(sink);
    await clock.advanceAsync(500, 10);
    expect(shared.getOverride('orca', clock.now(), 10_000)).toBeNull();
    expect(shared.getOverride('raydium', clock.now(), 10_000)).not.toBeNull();
    expect(adapter.stats.labelMismatches).toBe(1);
    expect(sink.quotes).toHaveLength(1);
    expect(sink.latest('jupiter')?.fee.networkFeeUsd).toBe(0); // no fee state yet → reported as 0 and logged
    await adapter.stop();
  });
  it('uses the labels Jupiter serves for the venue programs (the Whirlpool program is "Whirlpool")', () => {
    // Regression: 'Orca Whirlpool' is not a Jupiter label; `dexes=Orca Whirlpool` answers 400.
    expect(JUPITER_DEX_LABELS).toEqual({
      raydium: 'Raydium',
      orca: 'Whirlpool',
      meteora: 'Meteora DLMM',
    });
    expect(JUPITER_DEX_PROGRAM_IDS.orca).toBe('whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc');
  });

  it('follows a label rename through the program-id map and keeps the built-in label for an unlisted program', async () => {
    const clock = createFakeClock();
    const fake = createFakeFetch();
    jupiterRoutes(fake);
    fake.route('api.jup.ag/swap/v1/program-id-to-label', () =>
      jsonResponse({
        [JUPITER_DEX_PROGRAM_IDS.raydium]: 'Raydium AMM',
        [JUPITER_DEX_PROGRAM_IDS.orca]: 'Whirlpool',
        // the Meteora DLMM program is missing from the map
        '9W959DqEETiGZocYWCQPaJ6sBmUzgfxXfqGeTEdp3aQP': 'Orca V2',
      }),
    );
    const warnings: unknown[] = [];
    const adapter = new JupiterAdapter({
      notionalUsd: 1_000,
      shared: new SolanaDexShared(),
      pollMs: 4_000,
      fetch: fake.fetch,
      clock,
      limiter: new RateLimiter(1_000, 100, clock),
      logger: {
        ...noopLogger,
        warn: (obj) => {
          warnings.push(obj);
        },
      },
    });
    await adapter.start(createRecordingSink());
    await clock.advanceAsync(200, 10);
    await adapter.stop();
    expect(adapter.labelFor('raydium')).toBe('Raydium AMM');
    expect(adapter.labelFor('orca')).toBe('Whirlpool');
    expect(adapter.labelFor('meteora')).toBe('Meteora DLMM');
    const dexes = fake.calls
      .filter((c) => c.url.pathname === '/swap/v1/quote')
      .map((c) => c.url.searchParams.get('dexes'));
    expect(new Set(dexes)).toEqual(new Set(['Raydium AMM', 'Whirlpool', 'Meteora DLMM']));
    expect(warnings.filter((w) => typeof w === 'object' && w !== null && 'programId' in w)).toEqual(
      [expect.objectContaining({ venue: 'meteora', programId: JUPITER_DEX_PROGRAM_IDS.meteora })],
    );
  });
  it('keeps every per-DEX override usable until its next refresh (keyless 16 s cycle)', async () => {
    // Registry wiring, keyless: Jupiter refreshes each venue's override once per 16 s cycle.
    const clock = createFakeClock();
    const fake = createFakeFetch(discoveryRoutes());
    jupiterRoutes(fake);
    const accounts = new Map<string, Uint8Array>([
      [RAYDIUM_VAULT_B, encodeSplTokenAccount(1_000n * 10n ** 9n)],
      [RAYDIUM_VAULT_A, encodeSplTokenAccount(150_000n * 10n ** 6n)],
      [
        ORCA_POOL,
        encodeWhirlpool({
          sqrtPrice: sqrtPriceX64(150, SOL.decimals, USDC_SOLANA.decimals),
          feeRate: 400,
          tickSpacing: 4,
          tokenMintA: SOL.address,
          tokenMintB: USDC_SOLANA.address,
        }),
      ],
      [
        METEORA_POOL,
        encodeLbPair({
          activeId: activeIdForPrice(150, 20, SOL.decimals, USDC_SOLANA.decimals),
          binStep: 20,
          baseFactor: 10_000,
          tokenXMint: SOL.address,
          tokenYMint: USDC_SOLANA.address,
        }),
      ],
    ]);
    const solanaRpc: SolanaRpcLike = {
      getMultipleAccounts: (addresses) =>
        Promise.resolve(
          addresses.map((a) => {
            const data = accounts.get(a);
            return data === undefined ? null : { data: [toBase64(data), 'base64'], owner: 'x' };
          }),
        ),
      getRecentPrioritizationFees: () =>
        Promise.resolve([{ prioritizationFee: 20_000n, slot: 1n }]),
    };
    const config = parseFeedsConfig({
      env: 'dev',
      mode: 'live',
      fallback: 'none',
      cex: { venues: [] },
    });
    const adapters = createAdaptersFor('solana', config, {
      clock,
      fetch: fake.fetch,
      solanaRpc,
      random: () => 0,
    });
    expect(adapters.map((a) => a.id)).toEqual(['solana-onchain', 'jupiter']);
    const sink = createRecordingSink();
    await Promise.all(adapters.map((a) => a.start(sink)));
    await clock.advanceAsync(90_000, 250);
    await Promise.all(adapters.map((a) => a.stop()));
    for (const venue of ['raydium', 'orca', 'meteora']) {
      const quotes = sink.quotes.filter((q) => q.venue === venue);
      const first = quotes.findIndex((q) => q.latencyMs !== undefined);
      expect(first).toBeGreaterThanOrEqual(0);
      const afterFirst = quotes.slice(first);
      expect(afterFirst.length).toBeGreaterThan(50);
      // `latencyMs` marks a quote built from Jupiter amounts. Without it the venue fell back to
      // the constant-product estimate: it must not flip between the two models every cycle.
      expect(afterFirst.filter((q) => q.latencyMs === undefined)).toEqual([]);
    }
  });

  it('stays live under the FeedManager on its real keyless cadence (one quote per 16 s)', async () => {
    const clock = createFakeClock();
    const fake = createFakeFetch();
    jupiterRoutes(fake);
    const adapter = new JupiterAdapter({
      notionalUsd: 1_000,
      shared: new SolanaDexShared(),
      fetch: fake.fetch,
      clock,
      random: () => 0,
    });
    const manager = new FeedManager('solana', {
      env: 'dev',
      mode: 'live',
      fallback: 'none',
      adapters: () => [adapter],
      clock,
      random: () => 0,
    });
    const health: string[] = [];
    const quoteTs: number[] = [];
    manager.on('status', (s) => {
      if (s.id === 'jupiter') health.push(s.health);
    });
    manager.on('quotes', (event) => quoteTs.push(event.updated.ts));
    const start = clock.now();
    await manager.start();
    await clock.advanceAsync(120_000, 250);
    // Labels + 2 aggregator requests at 0.5 req/s: first quote after ~4 s, then one per 16 s cycle.
    expect(quoteTs.length).toBeGreaterThanOrEqual(7);
    expect(quoteTs[0]).toBeLessThanOrEqual(start + 5_000);
    const gaps = quoteTs.slice(1).map((ts, i) => ts - (quoteTs[i] ?? ts));
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(15_500);
    expect(Math.max(...gaps)).toBeLessThanOrEqual(16_500);
    expect(health).toEqual(['live']); // never stale between two polls
    await manager.stop();
  });

  it('derives the request cycle from the request budget', () => {
    expect(jupiterCycleMs(3, false)).toBe(16_000);
    expect(jupiterCycleMs(3, true)).toBe(8_000);
    expect(jupiterCycleMs(1, true)).toBe(4_000);
    expect(jupiterCycleMs(0, true)).toBe(4_000); // never below the poll period
    expect(jupiterCycleMs(3, true, 30_000)).toBe(30_000);
    const keyless = new JupiterAdapter({ notionalUsd: 1_000, shared: new SolanaDexShared() });
    expect(keyless.cycleMs).toBe(16_000);
    expect(keyless.overrideMaxAgeMs).toBe(32_000);
  });

  it('declares health thresholds on its own request cycle (keyless 16 s, keyed 8 s, never below pollMs)', () => {
    const make = (extra: { apiKey?: string; pollMs?: number }): JupiterAdapter =>
      new JupiterAdapter({ notionalUsd: 1_000, shared: new SolanaDexShared(), ...extra });
    // 2 aggregator + 6 per-DEX requests per cycle: 8 / 0.5 req/s keyless, 8 / 1 req/s with a key.
    expect(make({}).healthThresholds()).toEqual({ staleAfterMs: 32_000, downAfterMs: 64_000 });
    expect(make({ apiKey: 'k' }).healthThresholds()).toEqual({
      staleAfterMs: 16_000,
      downAfterMs: 32_000,
    });
    expect(make({ apiKey: 'k', pollMs: 30_000 }).healthThresholds()).toEqual({
      staleAfterMs: 60_000,
      downAfterMs: 120_000,
    });
  });
});
