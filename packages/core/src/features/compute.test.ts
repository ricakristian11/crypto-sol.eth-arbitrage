import { describe, expect, it } from 'vitest';
import { quote, snapshot } from '../__fixtures__/market.js';
import { UnknownVenueError } from '../errors.js';
import { History } from '../history.js';
import { createRng } from '../rng.js';
import { DEFAULT_NOTIONAL_USD, SECS_SINCE_LAST_OPP_CAP, computeFeatures } from './compute.js';
import { FEATURE_NAMES } from './names.js';

const NOW = Date.UTC(2026, 0, 1, 13, 30, 0);

/** raydium (buy) mid fixed at 100, orca (sell) mid rising 100 → 100.5 over six 1 s samples; no LP fees. */
function series(): History {
  const h = new History('solana', 100);
  for (let i = 0; i <= 5; i += 1) {
    const ts = NOW - (5 - i) * 1_000;
    h.push(
      snapshot(ts, [
        quote('raydium', 100, { feeBps: 0, networkFeeUsd: 0.05, ts }),
        quote('orca', 100 + i * 0.1, { feeBps: 0, networkFeeUsd: 0.15, ts }),
        quote('binance', 100, { feeBps: 0, ts }),
      ]),
    );
  }
  return h;
}

describe('computeFeatures', () => {
  it('matches hand-computed values', () => {
    const f = computeFeatures(series(), 'raydium->orca', NOW, { lrPredBps: 7 })!;
    expect(f.spread_bps).toBeCloseTo(50, 9); // (100.5 / 100 − 1) × 1e4
    expect(f.net_bps).toBeCloseTo(48, 9); // 50 bps − $0.20 of network fees on $1 000
    expect(f.spread_mean_5).toBeCloseTo(30, 9); // mean(10, 20, 30, 40, 50)
    // spreads 0..50: mean 25, population std √(1750 / 6)
    expect(f.spread_z_20).toBeCloseTo(25 / Math.sqrt(1_750 / 6), 9);
    // pair mids 100, 100.05, …, 100.25
    expect(f.mid_ret_1).toBeCloseTo((100.25 / 100.2 - 1) * 10_000, 9);
    expect(f.mid_ret_5).toBeCloseTo((100.25 / 100 - 1) * 10_000, 9);
    expect(f.vol_20).toBeGreaterThan(0);
    expect(f.vol_20).toBeLessThan(0.01);
    expect(f.gas_bps).toBeCloseTo(2, 9); // $0.20 / $1 000
    expect(f.hour_utc).toBeCloseTo(13.5, 9);
    expect(f.secs_since_last_opp).toBe(1); // the previous sample (t − 1 s) already had net_bps > 0
    expect(f.quote_age_ms).toBe(0);
    expect(f.lr_pred_bps).toBe(7);
    expect(Object.keys(f).sort()).toEqual([...FEATURE_NAMES].sort());
    expect(DEFAULT_NOTIONAL_USD).toBe(1_000);
  });

  it('spread_z_20 is exactly 0 on a constant spread series (no float-noise ±1)', () => {
    // 20 identical spreads: sum / 20 is often one ulp off the value, so every deviation is the same
    // tiny non-zero number, the std equals its absolute value and the z-score came out as ±1.
    // A constant spread is the normal quiet state of Ethereum DEX↔DEX pairs (one update per block).
    const rng = createRng(20_260_101);
    const seen = new Set<number>();
    for (let k = 0; k < 300; k += 1) {
      const h = new History('ethereum', 64);
      const uni = quote('uniswap-v3-500', rng.uniform(2_900, 3_100), {
        chain: 'ethereum',
        networkFeeUsd: 1.2,
        ts: NOW - 24_000,
      });
      const curve = quote('curve-tricrypto', rng.uniform(2_900, 3_100), {
        chain: 'ethereum',
        networkFeeUsd: 1.6,
        ts: NOW - 24_000,
      });
      for (let i = 24; i >= 0; i -= 1)
        h.push({ chain: 'ethereum', ts: NOW - i * 1_000, quotes: [uni, curve] });
      const f = computeFeatures(h, 'uniswap-v3-500->curve-tricrypto', NOW);
      expect(f).not.toBeNull();
      seen.add(f?.spread_z_20 ?? Number.NaN);
      expect(f?.vol_20).toBe(0);
    }
    expect([...seen]).toEqual([0]);
  });

  it('spread_z_20 still reports a small but real deviation', () => {
    // 19 samples at 10 bps and a last one 0.001 bps higher: z = √19 exactly as for any single outlier.
    const h = new History('solana', 64);
    for (let i = 19; i >= 0; i -= 1) {
      const ts = NOW - i * 1_000;
      const spreadBps = i === 0 ? 10.001 : 10;
      h.push(
        snapshot(ts, [
          quote('raydium', 100, { feeBps: 0, ts }),
          quote('orca', 100 * (1 + spreadBps / 10_000), { feeBps: 0, ts }),
        ]),
      );
    }
    const f = computeFeatures(h, 'raydium->orca', NOW);
    expect(f?.spread_z_20).toBeCloseTo(Math.sqrt(19), 3);
  });

  it('vol_20 is the population std of 1-sample mid returns in bps', () => {
    const h = new History('solana', 10);
    for (const [i, mid] of [100, 101, 101].entries()) {
      h.push(
        snapshot(i * 1_000, [
          quote('raydium', mid, { feeBps: 0 }),
          quote('orca', mid, { feeBps: 0 }),
        ]),
      );
    }
    const f = computeFeatures(h, 'raydium->orca', 2_000)!;
    // returns [100, 0] bps → mean 50, std 50
    expect(f.vol_20).toBeCloseTo(50, 6);
    expect(f.mid_ret_1).toBeCloseTo(0, 9);
    expect(f.mid_ret_5).toBeCloseTo(100, 6); // fewer than 5 earlier samples: measured from the earliest one
  });

  it('never looks ahead: later samples do not change the features at an earlier time', () => {
    const h = series();
    const before = computeFeatures(h, 'raydium->orca', NOW)!;
    h.push(
      snapshot(NOW + 1_000, [
        quote('raydium', 100, { feeBps: 0 }),
        quote('orca', 250, { feeBps: 0 }),
      ]),
    );
    h.push(
      snapshot(NOW + 2_000, [
        quote('raydium', 100, { feeBps: 0 }),
        quote('orca', 10, { feeBps: 0 }),
      ]),
    );
    expect(computeFeatures(h, 'raydium->orca', NOW)).toEqual(before);
    // between samples only the clock-relative features move
    expect(computeFeatures(h, 'raydium->orca', NOW + 500)).toEqual({
      ...before,
      quote_age_ms: 500,
      secs_since_last_opp: 1.5,
    });
    const later = computeFeatures(h, 'raydium->orca', NOW + 1_000)!;
    expect(later.spread_bps).toBeCloseTo(15_000, 6);
  });

  it('secs_since_last_opp uses the known timestamp, else the last positive-net sample, else the cap', () => {
    const h = series();
    expect(
      computeFeatures(h, 'raydium->orca', NOW, { lastOppTs: NOW - 90_000 })!.secs_since_last_opp,
    ).toBe(90);
    expect(
      computeFeatures(h, 'raydium->orca', NOW, { lastOppTs: NOW - 1e9 })!.secs_since_last_opp,
    ).toBe(SECS_SINCE_LAST_OPP_CAP);
    // a known timestamp in the future is ignored (no look-ahead)
    expect(
      computeFeatures(h, 'raydium->orca', NOW, { lastOppTs: NOW + 1 })!.secs_since_last_opp,
    ).toBe(1);
    // orca → raydium never had a positive net
    expect(computeFeatures(h, 'orca->raydium', NOW)!.secs_since_last_opp).toBe(
      SECS_SINCE_LAST_OPP_CAP,
    );
    expect(computeFeatures(h, 'orca->raydium', NOW)!.net_bps).toBeLessThan(0);
  });

  it('quote_age_ms is the age of the older leg and lr_pred_bps defaults to 0', () => {
    const h = new History('solana', 10);
    h.push(
      snapshot(NOW, [
        quote('raydium', 100, { ts: NOW - 1_500 }),
        quote('orca', 100, { ts: NOW - 200 }),
      ]),
    );
    const f = computeFeatures(h, 'raydium->orca', NOW)!;
    expect(f.quote_age_ms).toBe(1_500);
    expect(f.lr_pred_bps).toBe(0);
    expect(computeFeatures(h, 'raydium->orca', NOW, { lrPredBps: null })!.lr_pred_bps).toBe(0);
  });

  it('returns null without data for the pair and rejects unknown venues', () => {
    const h = series();
    expect(computeFeatures(h, 'nonsense', NOW)).toBeNull();
    expect(computeFeatures(h, 'raydium->meteora', NOW)).toBeNull(); // meteora never quoted
    expect(computeFeatures(new History('solana', 5), 'raydium->orca', NOW)).toBeNull();
    expect(computeFeatures(h, 'raydium->orca', NOW - 10_000)).toBeNull(); // nothing at or before
    expect(() => computeFeatures(h, 'raydium->nope', NOW)).toThrow(UnknownVenueError);
  });

  it('honours notional and rebalance options (inventory pair)', () => {
    const h = series();
    const a = computeFeatures(h, 'binance->orca', NOW, {
      notionalUsd: 1_000,
      rebalanceCostBps: 0,
    })!;
    const b = computeFeatures(h, 'binance->orca', NOW, {
      notionalUsd: 1_000,
      rebalanceCostBps: 10,
    })!;
    expect(a.net_bps - b.net_bps).toBeCloseTo(10, 9);
    const c = computeFeatures(h, 'binance->orca', NOW, {
      notionalUsd: 10_000,
      rebalanceCostBps: 0,
    })!;
    expect(c.gas_bps).toBeCloseTo(a.gas_bps / 10, 9);
  });
});
