import { describe, expect, it } from 'vitest';
import { EMPTY_BACKTEST, backtest, maxDrawdown } from './backtest.js';
import { emptyFeatureVector } from './features/names.js';
import type { OpportunitySnapshot } from './types.js';

function snap(ts: number, realizedNetBps: number | null, pairKey = 'raydium->orca'): OpportunitySnapshot {
  const [buyVenue = '', sellVenue = ''] = pairKey.split('->');
  return {
    chain: 'solana',
    pairKey,
    buyVenue,
    sellVenue,
    ts,
    notionalUsd: 1_000,
    netBps: 8,
    executionClass: 'atomic',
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
  const snaps = [snap(3_000, 20), snap(1_000, 10), snap(2_000, -5), snap(2_500, null), snap(4_000, -30, 'binance->orca')];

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
    expect(r.byPair['raydium->orca']).toEqual({ n: 3, hitRate: 2 / 3, totalNetUsd: expect.closeTo(2.5, 12) as number, avgNetBps: expect.closeTo(25 / 3, 12) as number });
    expect(r.byPair['binance->orca']).toEqual({ n: 1, hitRate: 0, totalNetUsd: -3, avgNetBps: -30 });
  });

  it('applies the gate, scales with notional and handles degenerate inputs', () => {
    const gated = backtest(snaps, (s) => s.features.spread_bps >= 3_000, { notionalUsd: 10_000 });
    expect(gated.n).toBe(2);
    expect(gated.totalNetUsd).toBeCloseTo(20 - 30, 12);
    expect(gated.hitRate).toBe(0.5);
    const single = backtest(snaps, (s) => s.ts === 1_000, { notionalUsd: 1_000 });
    expect(single).toMatchObject({ n: 1, hitRate: 1, totalNetUsd: 1, avgNetBps: 10, maxDrawdownUsd: 0, sharpeLike: 0 });
    const flat = backtest([snap(1, 5), snap(2, 5)], () => true, { notionalUsd: 1_000 });
    expect(flat.sharpeLike).toBe(0); // zero std
    expect(backtest(snaps, () => false, { notionalUsd: 1_000 })).toEqual(EMPTY_BACKTEST);
    expect(backtest([snap(1, null)], () => true, { notionalUsd: 1_000 })).toEqual(EMPTY_BACKTEST);
    expect(() => backtest(snaps, () => true, { notionalUsd: 0 })).toThrow(RangeError);
  });
});
