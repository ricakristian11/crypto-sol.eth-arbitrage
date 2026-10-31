import { describe, expect, it } from 'vitest';
import { MoneyError } from './errors.js';
import {
  quoteFromCexTick,
  quoteFromDexAmounts,
  quoteFromDexMid,
  referenceMid,
  type QuoteMeta,
} from './quotes.js';

const meta: QuoteMeta = {
  venue: 'binance',
  chain: 'solana',
  pair: 'SOL/USDC',
  ts: 123,
  source: 'live',
  latencyMs: 40,
};
const depth = { topOfBookUsd: 50_000, slippageBpsPer10k: 3 };

describe('quoteFromCexTick', () => {
  it('buys at ask / (1 − fee) and sells at bid × (1 − fee)', () => {
    const q = quoteFromCexTick({ bid: 99.99, ask: 100.01 }, 1_000, 10, depth, meta);
    expect(q.mid).toBeCloseTo(100, 12);
    expect(q.bid).toBe(99.99);
    expect(q.ask).toBe(100.01);
    expect(q.buyPrice).toBeCloseTo(100.01 / 0.999, 12);
    expect(q.sellPrice).toBeCloseTo(99.99 * 0.999, 12);
    // $1 000 at a 90 bps taker fee buys 1 000 × 0.991 / 100 base, i.e. an effective 100.9082, not 100.90
    const coinbase = quoteFromCexTick({ bid: 100, ask: 100 }, 1_000, 90, depth, meta);
    expect(coinbase.buyPrice).toBeCloseTo(100 / 0.991, 12);
    expect(1_000 / coinbase.buyPrice).toBeCloseTo((1_000 * (1 - 0.009)) / 100, 12);
    expect(coinbase.buyPrice).toBeGreaterThan(100.9);
    expect(() => quoteFromCexTick({ bid: 100, ask: 100 }, 1, 10_000, depth, meta)).toThrow(
      MoneyError,
    );
    expect(q.fee).toEqual({
      lpOrTakerBps: 10,
      networkFeeUsd: 0,
      impactBps: expect.closeTo(1, 9) as number,
    });
    expect(q).toMatchObject({
      venue: 'binance',
      chain: 'solana',
      pair: 'SOL/USDC',
      ts: 123,
      source: 'live',
      latencyMs: 40,
    });
  });

  it('adds linear slippage beyond the top of book', () => {
    const q = quoteFromCexTick({ bid: 100, ask: 100 }, 70_000, 0, depth, meta);
    // $20k beyond the top of book × 3 bps per $10k = 6 bps each side
    expect(q.buyPrice).toBeCloseTo(100.06, 9);
    expect(q.sellPrice).toBeCloseTo(99.94, 9);
    expect(q.fee.impactBps).toBeCloseTo(6, 9);
  });

  it('rejects invalid ticks', () => {
    expect(() => quoteFromCexTick({ bid: 100.02, ask: 100.01 }, 1, 0, depth, meta)).toThrow(
      MoneyError,
    );
    expect(() => quoteFromCexTick({ bid: 0, ask: 1 }, 1, 0, depth, meta)).toThrow(MoneyError);
    expect(() => quoteFromCexTick({ bid: Number.NaN, ask: 1 }, 1, 0, depth, meta)).toThrow(
      MoneyError,
    );
  });
});

describe('quoteFromDexMid', () => {
  const dec = { base: 9, quote: 6 };
  const dexMeta: QuoteMeta = { ...meta, venue: 'raydium', source: 'simulated' };

  it('applies the LP fee and constant-product impact on virtual reserves', () => {
    // TVL $2M at mid 100 → 1 000 000 USDC and 10 000 SOL; $1 000 is 0.1 % of the quote reserve
    const q = quoteFromDexMid(100, 2_000_000, 30, 1_000, 0.05, dec, dexMeta);
    expect(q.mid).toBe(100);
    expect(q.buyPrice).toBeCloseTo(100.40089, 4);
    expect(q.sellPrice).toBeCloseTo(99.60071, 4);
    expect(q.fee.lpOrTakerBps).toBe(30);
    expect(q.fee.networkFeeUsd).toBe(0.05);
    expect(q.fee.impactBps).toBeCloseTo(9.96, 1);
    expect(q.bid).toBeUndefined();
    expect(q.latencyMs).toBe(40);
    const bigger = quoteFromDexMid(100, 2_000_000, 30, 10_000, 0.05, dec, dexMeta);
    expect(bigger.fee.impactBps).toBeGreaterThan(q.fee.impactBps * 5);
    const deeper = quoteFromDexMid(100, 200_000_000, 30, 1_000, 0.05, dec, dexMeta);
    expect(deeper.fee.impactBps).toBeLessThan(0.2);
  });

  it('carries a hidden route fee in the impact figure (Jupiter reports 0 bps)', () => {
    const q = quoteFromDexMid(
      100,
      20_000_000,
      0,
      1_000,
      0.05,
      dec,
      { ...dexMeta, venue: 'jupiter' },
      { chargedFeeBps: 20 },
    );
    expect(q.fee.lpOrTakerBps).toBe(0);
    expect(q.buyPrice).toBeGreaterThan(100 * 1.002);
    expect(q.fee.impactBps).toBeGreaterThan(20);
    expect(q.fee.impactBps).toBeLessThan(22);
  });

  it('rejects invalid inputs', () => {
    expect(() => quoteFromDexMid(0, 1e6, 30, 1_000, 0, dec, dexMeta)).toThrow(MoneyError);
    expect(() => quoteFromDexMid(100, 1e6, 30, 0, 0, dec, dexMeta)).toThrow(MoneyError);
    expect(() => quoteFromDexMid(100, 1e6, 30, 1e-9, 0, dec, dexMeta)).toThrow(MoneyError);
  });
});

describe('quoteFromDexAmounts', () => {
  const dec = { base: 18, quote: 6 };
  const ethMeta: QuoteMeta = {
    venue: 'uniswap-v3-500',
    chain: 'ethereum',
    pair: 'ETH/USDC',
    ts: 1,
    source: 'live',
  };

  it('derives effective prices straight from quoter amounts', () => {
    const q = quoteFromDexAmounts(
      {
        amountInBuy: 3_000_000_000n, // 3 000 USDC
        amountOutBuy: 998_000_000_000_000_000n, // 0.998 ETH
        amountInSell: 1_000_000_000_000_000_000n, // 1 ETH
        amountOutSell: 2_994_000_000n, // 2 994 USDC
        mid: 3_000,
      },
      dec,
      0.9,
      5,
      ethMeta,
    );
    expect(q.buyPrice).toBeCloseTo(3_000 / 0.998, 9);
    expect(q.sellPrice).toBeCloseTo(2_994, 9);
    expect(q.mid).toBe(3_000);
    expect(q.fee.networkFeeUsd).toBe(0.9);
    expect(q.fee.lpOrTakerBps).toBe(5);
    // fee-stripped impact: buy (3000/0.998 × 0.9995 / 3000 − 1), sell (1 − 2994 / 0.9995 / 3000)
    const buyImpact = (((3_000 / 0.998) * 0.9995) / 3_000 - 1) * 10_000;
    const sellImpact = (1 - 2_994 / 0.9995 / 3_000) * 10_000;
    expect(q.fee.impactBps).toBeCloseTo((buyImpact + sellImpact) / 2, 9);
    expect(q.latencyMs).toBeUndefined();
  });

  it('derives the mid from fee-stripped prices when none is given and guards inputs', () => {
    const amounts = {
      amountInBuy: 3_000_000_000n,
      amountOutBuy: 998_000_000_000_000_000n,
      amountInSell: 1_000_000_000_000_000_000n,
      amountOutSell: 2_994_000_000n,
    };
    const q = quoteFromDexAmounts(amounts, dec, 0, 5, ethMeta);
    const feeFactor = 1 - 5 / 10_000;
    expect(q.mid).toBeCloseTo(((3_000 / 0.998) * feeFactor + 2_994 / feeFactor) / 2, 9);
    expect(() => quoteFromDexAmounts({ ...amounts, amountOutBuy: 0n }, dec, 0, 5, ethMeta)).toThrow(
      MoneyError,
    );
    expect(() => quoteFromDexAmounts({ ...amounts, mid: -1 }, dec, 0, 5, ethMeta)).toThrow(
      MoneyError,
    );
  });
});

describe('referenceMid', () => {
  it('is the median of finite positive mids', () => {
    const q = (mid: number) => ({
      ...quoteFromCexTick({ bid: 1, ask: 1 }, 1, 0, depth, meta),
      mid,
    });
    expect(referenceMid([])).toBeNull();
    expect(referenceMid([q(3), q(1), q(2)])).toBe(2);
    expect(referenceMid([q(4), q(1), q(2), q(3)])).toBe(2.5);
    expect(referenceMid([q(5), q(Number.NaN), q(0), q(-1)])).toBe(5);
    expect(referenceMid([q(Number.NaN)])).toBeNull();
  });
});
