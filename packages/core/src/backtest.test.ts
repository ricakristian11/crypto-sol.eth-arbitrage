import { describe, expect, it } from 'vitest';
import { EMPTY_BACKTEST, backtest, maxDrawdown, scoreSnapshot } from './backtest.js';
import { emptyFeatureVector } from './features/names.js';
import { DEFAULT_PAPER_CHAIN_CONFIG, fillFailureProbFor } from './paper/config.js';
import type { ExecutionClass, OpportunitySnapshot } from './types.js';

function snap(
  ts: number,
  realizedNetBps: number | null,
  pairKey = 'raydium->orca',
  executionClass: ExecutionClass = 'atomic',
): OpportunitySnapshot {
  const [buyVenue = '', sellVenue = ''] = pairKey.split('->');
  return {
    chain: 'solana',
    pairKey,
    buyVenue,
    sellVenue,
    ts,
    notionalUsd: 1_000,
    netBps: 8,
    networkFeeBps: 0.2,
    executionClass,
    features: { ...emptyFeatureVector(), spread_bps: ts },
    realizedNetBps,
  };
}

describe('maxDrawdown', () => {
  it('is the largest peak-to-trough fall of a cumulative path starting at 0', () => {
    expect(maxDrawdown([])).toBe(0);
    expect(maxDrawdown([1, 2, 3])).toBe(0);
    expect(maxDrawdown([-1, -3, 2])).toBe(3);
    expect(maxDrawdown([1, 0.5, 2.5, -0.5])).toBe(3);
    expect(maxDrawdown([5, 1, 4, 0])).toBe(5);
  });
});

describe('backtest', () => {
  const snaps = [
    snap(3_000, 20),
    snap(1_000, 10),
    snap(2_000, -5),
    snap(2_500, null),
    snap(4_000, -30, 'binance->orca'),
  ];

  it('scores hand-built snapshots', () => {
    const r = backtest(snaps, () => true, { notionalUsd: 1_000 });
    // ordered by ts: 10, −5, 20, −30 bps on $1 000 → $1, −$0.5, $2, −$3
    expect(r.n).toBe(4);
    expect(r.hitRate).toBe(0.5);
    expect(r.totalNetUsd).toBeCloseTo(-0.5, 12);
    expect(r.avgNetBps).toBeCloseTo(-1.25, 12);
    expect(r.maxDrawdownUsd).toBeCloseTo(3, 12); // peak 2.5 → trough −0.5
    const mean = -1.25;
    const std = Math.sqrt((100 + 25 + 400 + 900) / 4 - mean * mean);
    expect(r.sharpeLike).toBeCloseTo(mean / std, 12);
    expect(r.byPair['raydium->orca']).toEqual({
      n: 3,
      hitRate: 2 / 3,
      totalNetUsd: expect.closeTo(2.5, 12) as number,
      avgNetBps: expect.closeTo(25 / 3, 12) as number,
    });
    expect(r.byPair['binance->orca']).toEqual({
      n: 1,
      hitRate: 0,
      totalNetUsd: -3,
      avgNetBps: -30,
    });
  });

  it('applies the gate, scales with notional and handles degenerate inputs', () => {
    const gated = backtest(snaps, (s) => s.features.spread_bps >= 3_000, { notionalUsd: 10_000 });
    expect(gated.n).toBe(2);
    expect(gated.totalNetUsd).toBeCloseTo(20 - 30, 12);
    expect(gated.hitRate).toBe(0.5);
    const single = backtest(snaps, (s) => s.ts === 1_000, { notionalUsd: 1_000 });
    expect(single).toMatchObject({
      n: 1,
      hitRate: 1,
      totalNetUsd: 1,
      avgNetBps: 10,
      maxDrawdownUsd: 0,
      sharpeLike: 0,
    });
    const flat = backtest([snap(1, 5), snap(2, 5)], () => true, { notionalUsd: 1_000 });
    expect(flat.sharpeLike).toBe(0); // zero std
    expect(backtest(snaps, () => false, { notionalUsd: 1_000 })).toEqual(EMPTY_BACKTEST);
    expect(backtest([snap(1, null)], () => true, { notionalUsd: 1_000 })).toEqual(EMPTY_BACKTEST);
    expect(() => backtest(snaps, () => true, { notionalUsd: 0 })).toThrow(RangeError);
  });

  it('scores with the paper execution model when asked: atomic reverts cost fees only and fill failure is an expected value', () => {
    const chain = {
      latencyMs: 600,
      fillFailureProb: 0.3,
      fillFailureSlopePerBps: 0.01,
      maxFillFailureProb: 0.6,
    };
    const p = fillFailureProbFor(chain, 8); // 0.38 for the 8 bps expected net every snap() carries
    expect(p).toBeCloseTo(0.38, 12);
    // atomic win: (1 − p) × 20 + p × (−0.2)
    expect(scoreSnapshot(snap(1, 20), { chain })).toEqual({
      netBps: expect.closeTo(0.62 * 20 - 0.38 * 0.2, 12) as number,
      winProb: expect.closeTo(0.62, 12) as number,
    });
    // atomic loss reverts: only the network fees are lost, whether or not the fill fails
    expect(scoreSnapshot(snap(1, -40), { chain })).toEqual({
      netBps: expect.closeTo(-0.2, 12) as number,
      winProb: 0,
    });
    // inventory loss fills at the re-priced level when it lands
    expect(scoreSnapshot(snap(1, -40, 'binance->orca', 'inventory'), { chain })).toEqual({
      netBps: expect.closeTo(0.62 * -40 - 0.38 * 0.2, 12) as number,
      winProb: 0,
    });
    // raw scoring is the upper bound: no fees, no failure
    expect(scoreSnapshot(snap(1, 20))).toEqual({ netBps: 20, winProb: 1 });
    expect(scoreSnapshot(snap(1, -40))).toEqual({ netBps: -40, winProb: 0 });

    const raw = backtest(snaps, () => true, { notionalUsd: 1_000 });
    const real = backtest(snaps, () => true, { notionalUsd: 1_000, execution: { chain } });
    expect(real.n).toBe(raw.n);
    expect(real.hitRate).toBeCloseTo((0.62 + 0.62) / 4, 12); // two winners, each landing with prob 0.62
    expect(real.hitRate).toBeLessThan(raw.hitRate);
    // 10 and 20 bps winners scaled by 0.62 minus fee on failure; the −5 and −30 atomic losses become −0.2 each
    const expectedBps = [10, -5, 20, -30].map((b) => (b > 0 ? 0.62 * b - 0.38 * 0.2 : -0.2));
    expect(real.avgNetBps).toBeCloseTo(expectedBps.reduce((a, b) => a + b, 0) / 4, 12);
    expect(real.totalNetUsd).toBeCloseTo(
      (expectedBps.reduce((a, b) => a + b, 0) / 10_000) * 1_000,
      12,
    );
    expect(real.totalNetUsd).toBeGreaterThan(raw.totalNetUsd); // the reverts protect the atomic losers here
    expect(real.byPair['binance->orca']).toEqual({
      n: 1,
      hitRate: 0,
      totalNetUsd: expect.closeTo(-0.02, 12) as number,
      avgNetBps: expect.closeTo(-0.2, 12) as number,
    });
    expect(
      backtest(snaps, () => true, {
        notionalUsd: 1_000,
        execution: { chain: DEFAULT_PAPER_CHAIN_CONFIG.ethereum },
      }).hitRate,
    ).toBeLessThan(real.hitRate);
  });
});
