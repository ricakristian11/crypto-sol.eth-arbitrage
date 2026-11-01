import { SOL, USDC_SOLANA } from '@arb/core';
import { describe, expect, it } from 'vitest';
import { RateLimiter } from '../../util/rateLimiter.js';
import { createFakeClock } from '../../testing/fakeClock.js';
import { createFakeFetch, jsonResponse, type FakeFetch } from '../../testing/fakeFetch.js';
import { createRecordingSink } from '../../testing/fakeSink.js';
import { JUPITER_DEX_LABELS, JupiterAdapter, jupiterQuoteV1Url } from './jupiter.js';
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

/** Bodies in the documented v1 `quote` and v2 `order` shapes with synthetic amounts (host blocked here). */
function jupiterRoutes(fake: FakeFetch, labelOverride: Partial<Record<string, string>> = {}): void {
  fake.route('api.jup.ag/swap/v1/program-id-to-label', () =>
    jsonResponse({
      '675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8': 'Raydium',
      whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc: 'Orca Whirlpool',
      LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo: 'Meteora DLMM',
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
      jupiterQuoteV1Url('https://api.jup.ag', 'in', 'out', 123n, 50, 'Orca Whirlpool'),
    );
    expect(url.pathname).toBe('/swap/v1/quote');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      inputMint: 'in',
      outputMint: 'out',
      amount: '123',
      slippageBps: '50',
      onlyDirectRoutes: 'true',
      dexes: 'Orca Whirlpool',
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
    jupiterRoutes(fake, { 'Orca Whirlpool': 'Raydium' });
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
});
