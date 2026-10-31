import { describe, expect, it } from 'vitest';
import { emptyFeatureVector, type FeatureVector } from '../features/names.js';
import { createRng } from '../rng.js';
import { DEFAULT_SIGNAL_OPTIONS, RidgeSignal } from './walkForward.js';

/** Linear world: realised net = 0.8 × spread − 5 + noise. */
function sample(rng: ReturnType<typeof createRng>, noise = 0): { f: FeatureVector; y: number } {
  const f = emptyFeatureVector();
  f.spread_bps = rng.uniform(0, 60);
  f.vol_20 = rng.uniform(0, 10);
  f.gas_bps = rng.uniform(0, 5);
  f.hour_utc = rng.uniform(0, 24);
  f.lr_pred_bps = 999; // excluded from the regression inputs
  return { f, y: 0.8 * f.spread_bps - 5 + (noise === 0 ? 0 : rng.normal(0, noise)) };
}

describe('RidgeSignal', () => {
  it('has no model before minSamples and refits every refitEvery samples on the trailing window', () => {
    const s = new RidgeSignal({ minSamples: 5, refitEvery: 3, window: 8, lambda: 0 });
    const rng = createRng(11);
    expect(s.hasModel()).toBe(false);
    expect(s.predict(emptyFeatureVector())).toBeNull();
    expect(s.coefficients()).toBeNull();
    expect(s.intercept()).toBeNull();
    expect(s.metrics()).toEqual({ n: 0, oosHitRate: 0, mae: 0, r2: 0 });
    for (let i = 0; i < 4; i += 1) {
      const { f, y } = sample(rng);
      s.addSample(f, y);
    }
    expect(s.hasModel()).toBe(false);
    expect(s.fits).toBe(0);
    s.addSample(sample(rng).f, 1);
    expect(s.hasModel()).toBe(true);
    expect(s.fits).toBe(1);
    expect(s.fittedOn).toBe(5);
    s.addSample(sample(rng).f, 1);
    s.addSample(sample(rng).f, 1);
    expect(s.fits).toBe(1);
    s.addSample(sample(rng).f, 1);
    expect(s.fits).toBe(2);
    expect(s.fittedOn).toBe(8);
    for (let i = 0; i < 6; i += 1) s.addSample(sample(rng).f, 1);
    expect(s.size).toBe(8); // trailing window
    expect(s.fits).toBe(4);
    expect(s.fittedOn).toBe(8);
    expect(s.metrics().n).toBe(9); // every sample after the first fit was scored out-of-sample
  });

  it('scores sample k with a model fitted strictly before k (no look-ahead)', () => {
    const rng = createRng(5);
    const full = new RidgeSignal({ minSamples: 10, refitEvery: 1, window: 1_000, lambda: 0.01 });
    const preds: (number | null)[] = [];
    const targets: number[] = [];
    const samples = Array.from({ length: 60 }, () => sample(rng, 2));
    for (const { f, y } of samples) {
      preds.push(full.predict(f)); // what the walk-forward uses for this sample
      full.addSample(f, y);
      targets.push(y);
    }
    // 1. metrics() is computed from exactly those pre-add predictions
    const scored = preds.map((p, i) => ({ p, t: targets[i]! })).filter((r): r is { p: number; t: number } => r.p !== null);
    const mae = scored.reduce((a, r) => a + Math.abs(r.p - r.t), 0) / scored.length;
    expect(full.metrics().n).toBe(scored.length);
    expect(full.metrics().mae).toBeCloseTo(mae, 12);
    // 2. the prediction for sample k equals that of a model that never saw sample k or anything later
    for (const k of [10, 25, 59]) {
      const partial = new RidgeSignal({ minSamples: 10, refitEvery: 1, window: 1_000, lambda: 0.01 });
      for (let i = 0; i < k; i += 1) partial.addSample(samples[i]!.f, samples[i]!.y);
      expect(partial.predict(samples[k]!.f)).toBeCloseTo(preds[k]!, 12);
      // an absurd target at k changes later predictions, never the one for k itself
      const shocked = new RidgeSignal({ minSamples: 10, refitEvery: 1, window: 1_000, lambda: 0.01 });
      for (let i = 0; i < k; i += 1) shocked.addSample(samples[i]!.f, samples[i]!.y);
      const before = shocked.predict(samples[k]!.f);
      shocked.addSample(samples[k]!.f, 1e6);
      expect(before).toBeCloseTo(preds[k]!, 12);
      expect(shocked.predict(samples[k]!.f)).not.toBeCloseTo(preds[k]!, 0);
    }
  });

  it('learns a linear relation: near-perfect out-of-sample metrics and readable coefficients', () => {
    const rng = createRng(21);
    const s = new RidgeSignal({ minSamples: 20, refitEvery: 10, lambda: 0.001 });
    for (let i = 0; i < 200; i += 1) {
      const { f, y } = sample(rng);
      s.addSample(f, y);
    }
    const m = s.metrics();
    expect(m.n).toBe(180);
    expect(m.oosHitRate).toBeGreaterThan(0.95);
    expect(m.mae).toBeLessThan(0.05);
    expect(m.r2).toBeGreaterThan(0.99);
    const c = s.coefficients()!;
    expect(c.spread_bps).toBeGreaterThan(5); // standardised: 0.8 × std(spread ≈ 17)
    expect(Math.abs(c.vol_20)).toBeLessThan(0.05);
    expect(c.lr_pred_bps).toBe(0); // excluded input reported as 0 so the record is complete
    expect(Object.keys(c)).toHaveLength(12);
    expect(s.intercept()).toBeCloseTo(0.8 * 30 - 5, 0);
    const f = emptyFeatureVector();
    f.spread_bps = 40;
    expect(s.predict(f)).toBeCloseTo(27, 1);
  });

  it('validates options, exposes defaults and resets', () => {
    expect(DEFAULT_SIGNAL_OPTIONS).toMatchObject({ lambda: 1, refitEvery: 10, window: 500, minSamples: 20 });
    expect(() => new RidgeSignal({ refitEvery: 0 })).toThrow(RangeError);
    expect(() => new RidgeSignal({ window: 0 })).toThrow(RangeError);
    expect(() => new RidgeSignal({ minSamples: 0 })).toThrow(RangeError);
    expect(() => new RidgeSignal({ lambda: -1 })).toThrow(RangeError);
    const s = new RidgeSignal({ minSamples: 2, featureNames: ['spread_bps'] });
    expect(() => s.addSample(emptyFeatureVector(), Number.NaN)).toThrow(RangeError);
    s.addSample(emptyFeatureVector(), 1);
    s.addSample({ ...emptyFeatureVector(), spread_bps: 10 }, 2);
    expect(s.hasModel()).toBe(true);
    expect(s.coefficients()!.spread_bps).not.toBe(0);
    expect(s.coefficients()!.net_bps).toBe(0);
    s.reset();
    expect(s.hasModel()).toBe(false);
    expect(s.size).toBe(0);
    expect(s.fits).toBe(0);
    expect(s.metrics().n).toBe(0);
  });
});
