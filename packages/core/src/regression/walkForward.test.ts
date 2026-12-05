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
    const scored = preds
      .map((p, i) => ({ p, t: targets[i]! }))
      .filter((r): r is { p: number; t: number } => r.p !== null);
    const mae = scored.reduce((a, r) => a + Math.abs(r.p - r.t), 0) / scored.length;
    expect(full.metrics().n).toBe(scored.length);
    expect(full.metrics().mae).toBeCloseTo(mae, 12);
    // 2. the prediction for sample k equals that of a model that never saw sample k or anything later
    for (const k of [10, 25, 59]) {
      const partial = new RidgeSignal({
        minSamples: 10,
        refitEvery: 1,
        window: 1_000,
        lambda: 0.01,
      });
      for (let i = 0; i < k; i += 1) partial.addSample(samples[i]!.f, samples[i]!.y);
      expect(partial.predict(samples[k]!.f)).toBeCloseTo(preds[k]!, 12);
      // an absurd target at k changes later predictions, never the one for k itself
      const shocked = new RidgeSignal({
        minSamples: 10,
        refitEvery: 1,
        window: 1_000,
        lambda: 0.01,
      });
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

  it('hour_utc is not a regression input: the prediction does not jump when the hour wraps at 00:00 UTC', () => {
    // A default model fitted on the last minutes of the UTC day. The target drifts over the window, so
    // a linear hour_utc input picks the drift up as a coefficient on a column whose std is ≈ 0.04 h;
    // at 00:00:01 that column is −24 / 0.04 ≈ −600 sigma and the prediction used to jump by tens of bps.
    const rng = createRng(17);
    const s = new RidgeSignal();
    expect(s.options.featureNames).not.toContain('hour_utc');
    for (let i = 0; i < 500; i += 1) {
      const f = emptyFeatureVector();
      f.spread_bps = rng.uniform(0, 30);
      f.vol_20 = rng.uniform(0, 5);
      f.gas_bps = rng.uniform(0, 2);
      f.hour_utc = 23.85 + (0.14 * i) / 499;
      s.addSample(f, 0.8 * f.spread_bps - 5 + (8 * i) / 499 + rng.normal(0, 1));
    }
    const probe = emptyFeatureVector();
    probe.spread_bps = 15;
    probe.vol_20 = 2;
    probe.gas_bps = 1;
    const before = s.predict({ ...probe, hour_utc: 23 + 59 / 60 + 59 / 3_600 });
    const after = s.predict({ ...probe, hour_utc: 1 / 3_600 });
    expect(before).not.toBeNull();
    expect(after).toBe(before);
    expect(Math.abs(before ?? Number.NaN)).toBeLessThan(20);
    expect(s.coefficients()?.hour_utc).toBe(0);
  });

  it('clamps each standardised input to ±inputClampSigma so a near-constant column cannot dominate', () => {
    // secs_since_last_opp sits just under its 3 600 s cap for the whole window (std ≈ 0.6 s), then an
    // opportunity appears and it drops to 0: about −6 000 sigma on a column with a real coefficient.
    const fit = (inputClampSigma?: number): RidgeSignal => {
      const rng = createRng(29);
      const s = new RidgeSignal(inputClampSigma === undefined ? {} : { inputClampSigma });
      for (let i = 0; i < 300; i += 1) {
        const f = emptyFeatureVector();
        f.spread_bps = rng.uniform(0, 30);
        f.secs_since_last_opp = 3_600 - rng.uniform(0, 2);
        s.addSample(
          f,
          0.8 * f.spread_bps - 5 + 3 * (3_600 - f.secs_since_last_opp) + rng.normal(0, 0.5),
        );
      }
      return s;
    };
    const clamped = fit();
    const unclamped = fit(Number.POSITIVE_INFINITY);
    expect(DEFAULT_SIGNAL_OPTIONS.inputClampSigma).toBe(6);
    expect(clamped.options.inputClampSigma).toBe(6);

    const inRange = { ...emptyFeatureVector(), spread_bps: 12, secs_since_last_opp: 3_599 };
    expect(clamped.predict(inRange)).toBe(unclamped.predict(inRange)); // within ±6 sigma: identical

    const jump = { ...emptyFeatureVector(), spread_bps: 12, secs_since_last_opp: 0 };
    const wild = unclamped.predict(jump) ?? Number.NaN;
    const pred = clamped.predict(jump) ?? Number.NaN;
    expect(Math.abs(wild)).toBeGreaterThan(5_000); // what the gate used to see
    const coefficients = Object.values(clamped.coefficients() ?? {});
    const reach = 6 * coefficients.reduce((sum, c) => sum + Math.abs(c), 0);
    expect(Math.abs(pred - (clamped.intercept() ?? Number.NaN))).toBeLessThanOrEqual(reach + 1e-9);
    expect(Math.abs(pred)).toBeLessThan(40);

    expect(() => new RidgeSignal({ inputClampSigma: 0 })).toThrow(RangeError);
    expect(() => new RidgeSignal({ inputClampSigma: Number.NaN })).toThrow(RangeError);
  });

  it('validates options, exposes defaults and resets', () => {
    expect(DEFAULT_SIGNAL_OPTIONS).toMatchObject({
      lambda: 1,
      refitEvery: 10,
      window: 500,
      minSamples: 20,
    });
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

  it('rejects non-finite features, never predicts NaN and bounds the out-of-sample record list', () => {
    const rng = createRng(3);
    const s = new RidgeSignal({ minSamples: 5, refitEvery: 1, lambda: 0.01, oosWindow: 10 });
    for (let i = 0; i < 10; i += 1) {
      const { f, y } = sample(rng);
      s.addSample(f, y);
    }
    const bad = { ...sample(rng).f, vol_20: Number.NaN };
    expect(() => s.addSample(bad, 1)).toThrow(RangeError);
    expect(() => s.addSample({ ...sample(rng).f, gas_bps: Number.POSITIVE_INFINITY }, 1)).toThrow(
      RangeError,
    );
    expect(s.size).toBe(10); // the bad samples were not stored
    expect(s.predict(bad)).toBeNull(); // a NaN query gets no prediction rather than NaN
    for (let i = 0; i < 30; i += 1) {
      const { f, y } = sample(rng);
      s.addSample(f, y);
      expect(Number.isFinite(s.predict(f) ?? 0)).toBe(true);
    }
    const m = s.metrics();
    expect(m.n).toBe(10); // capped at oosWindow
    expect(Number.isFinite(m.mae) && Number.isFinite(m.r2) && Number.isFinite(m.oosHitRate)).toBe(
      true,
    );
    expect(() => new RidgeSignal({ oosWindow: 0 })).toThrow(RangeError);
  });

  it('keeps the previous model when a λ = 0 refit hits a singular (collinear or n ≤ p) window', () => {
    const s = new RidgeSignal({
      minSamples: 2,
      refitEvery: 1,
      window: 3,
      lambda: 0,
      featureNames: ['spread_bps', 'vol_20'],
    });
    const f = (spread: number, vol: number) => ({
      ...emptyFeatureVector(),
      spread_bps: spread,
      vol_20: vol,
    });
    // collinear: vol_20 = 2 × spread_bps with no regularisation → singular Gram matrix
    s.addSample(f(1, 2), 1);
    expect(() => s.addSample(f(2, 4), 2)).not.toThrow();
    expect(s.hasModel()).toBe(false);
    expect(s.fitFailures).toBe(1);
    expect(s.predict(f(3, 6))).toBeNull();
    // a well-posed window fits; the model then survives a later singular window
    s.addSample(f(3, 1), 3); // window [(1,2), (2,4), (3,1)]: not collinear → fits
    expect(s.hasModel()).toBe(true);
    expect(s.fits).toBe(1);
    s.addSample(f(5, 2), 5); // window [(2,4), (3,1), (5,2)]: fits
    expect(s.fits).toBe(2);
    const before = s.predict(f(4, 2));
    expect(Number.isFinite(before ?? Number.NaN)).toBe(true);
    s.addSample(f(7, 3), 7); // window [(3,1), (5,2), (7,3)]: on one line → singular, model kept
    expect(s.fitFailures).toBe(2);
    expect(s.fits).toBe(2);
    expect(s.hasModel()).toBe(true);
    expect(s.predict(f(4, 2))).toBe(before);
    s.reset();
    expect(s.fitFailures).toBe(0);
    // the same stream with λ > 0 never fails
    const ridge = new RidgeSignal({
      minSamples: 2,
      refitEvery: 1,
      window: 3,
      lambda: 1,
      featureNames: ['spread_bps', 'vol_20'],
    });
    for (const [a, b] of [
      [1, 2],
      [2, 4],
      [3, 6],
      [4, 8],
    ])
      ridge.addSample(f(a!, b!), a!);
    expect(ridge.fitFailures).toBe(0);
    expect(ridge.fits).toBe(3);
  });
});
