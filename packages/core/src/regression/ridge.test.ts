import { describe, expect, it } from 'vitest';
import { createRng } from '../rng.js';
import { fitRidge, predict, rawCoefficients, standardize } from './ridge.js';

function dataset(n: number, seed: number, noiseStd = 0): { x: number[][]; y: number[] } {
  const rng = createRng(seed);
  const x: number[][] = [];
  const y: number[] = [];
  for (let i = 0; i < n; i += 1) {
    const x1 = rng.uniform(-5, 5);
    const x2 = rng.uniform(0, 100);
    x.push([x1, x2]);
    y.push(3 + 2 * x1 - 0.5 * x2 + (noiseStd === 0 ? 0 : rng.normal(0, noiseStd)));
  }
  return { x, y };
}

describe('fitRidge', () => {
  it('recovers known coefficients from noise-free data with λ = 0', () => {
    const { x, y } = dataset(60, 1);
    const m = fitRidge(x, y, 0);
    const raw = rawCoefficients(m);
    expect(raw[0]).toBeCloseTo(2, 8);
    expect(raw[1]).toBeCloseTo(-0.5, 8);
    expect(m.n).toBe(60);
    expect(m.lambda).toBe(0);
    expect(m.intercept).toBeCloseTo(y.reduce((a, b) => a + b, 0) / y.length, 12);
    expect(predict(m, [1, 10])).toBeCloseTo(3 + 2 - 5, 8);
    expect(predict(m, [-2, 0])).toBeCloseTo(-1, 8);
  });

  it('recovers coefficients approximately from noisy data', () => {
    const { x, y } = dataset(400, 7, 0.5);
    const m = fitRidge(x, y, 0.1);
    const raw = rawCoefficients(m);
    expect(raw[0]).toBeCloseTo(2, 1);
    expect(raw[1]).toBeCloseTo(-0.5, 1);
    expect(predict(m, [0, 50])).toBeCloseTo(3 - 25, 0);
  });

  it('λ shrinks the standardised coefficients towards zero', () => {
    const { x, y } = dataset(50, 3, 1);
    const b0 = fitRidge(x, y, 0).coefficients;
    const b10 = fitRidge(x, y, 10).coefficients;
    const b1e4 = fitRidge(x, y, 10_000).coefficients;
    for (let j = 0; j < 2; j += 1) {
      expect(Math.abs(b10[j]!)).toBeLessThan(Math.abs(b0[j]!));
      expect(Math.abs(b1e4[j]!)).toBeLessThan(Math.abs(b10[j]!));
      // ≈ n / (n + λ) of the unshrunk value: 50 / 10 050 × β₀ with β₀ ≤ 15
      expect(Math.abs(b1e4[j]!)).toBeLessThan(0.1);
    }
  });

  it('gives a constant column a zero coefficient (even with λ = 0) and standardises columns', () => {
    const x = [
      [1, 5],
      [2, 5],
      [3, 5],
      [4, 5],
    ];
    const y = [2, 4, 6, 8];
    const m = fitRidge(x, y, 0);
    expect(m.stds[1]).toBe(1);
    expect(m.coefficients[1]).toBe(0);
    expect(rawCoefficients(m)[0]).toBeCloseTo(2, 10);
    expect(predict(m, [5, 5])).toBeCloseTo(10, 10);
    expect(fitRidge(x, y, 2).coefficients[1]).toBe(0);
    const onlyConstant = fitRidge([[5], [5], [5]], [1, 2, 3], 0);
    expect(onlyConstant.coefficients).toEqual([0]);
    expect(predict(onlyConstant, [5])).toBe(2);
    const z = standardize(x, m.means, m.stds);
    expect(z.map((r) => r[0])).toEqual([-3, -1, 1, 3].map((v) => v / Math.sqrt(5)));
    expect(z.every((r) => r[1] === 0)).toBe(true);
  });

  it('predict clamps each standardised input to ±clampSigma when asked to', () => {
    // y = 2·x0 + 3·x1 on x ∈ {−1, +1}²: means 0, stds 1, standardised coefficients (2, 3), intercept 10
    const x = [
      [-1, -1],
      [-1, 1],
      [1, -1],
      [1, 1],
    ];
    const model = fitRidge(
      x,
      x.map(([a, b]) => 10 + 2 * (a ?? 0) + 3 * (b ?? 0)),
      0,
    );
    expect(predict(model, [1, 1])).toBeCloseTo(15, 9);
    expect(predict(model, [1_000, 1])).toBeCloseTo(2_013, 6); // unclamped by default
    expect(predict(model, [1_000, 1], 6)).toBeCloseTo(10 + 2 * 6 + 3, 9);
    expect(predict(model, [-1_000, -1_000], 6)).toBeCloseTo(10 - 12 - 18, 9);
    expect(predict(model, [0.5, -0.5], 6)).toBe(predict(model, [0.5, -0.5])); // inside the range: identical
    expect(() => predict(model, [1, 1], 0)).toThrow(RangeError);
    expect(() => predict(model, [1, 1], Number.NaN)).toThrow(RangeError);
  });

  it('validates its inputs', () => {
    expect(() => fitRidge([], [], 1)).toThrow(RangeError);
    expect(() => fitRidge([[1]], [1, 2], 1)).toThrow(RangeError);
    expect(() => fitRidge([[1]], [1], -1)).toThrow(RangeError);
    const m = fitRidge(
      [
        [1, 2],
        [2, 3],
        [3, 5],
      ],
      [1, 2, 3],
      1,
    );
    expect(() => predict(m, [1])).toThrow(RangeError);
  });
});
