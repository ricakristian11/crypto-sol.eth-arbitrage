import { addDiagonal, at, matmul, matvec, row, solve, transpose, type Matrix, type Vector } from './linalg.js';

export interface RidgeModel {
  /** Coefficients on standardised features (comparable across features). */
  coefficients: number[];
  /** Intercept on the original scale (= mean of y). */
  intercept: number;
  means: number[];
  stds: number[];
  lambda: number;
  n: number;
}

function columnMeans(x: Matrix, p: number): number[] {
  const means = new Array<number>(p).fill(0);
  for (const r of x) for (let j = 0; j < p; j += 1) means[j] = at(means, j) + at(r, j);
  return means.map((m) => m / x.length);
}

function columnStds(x: Matrix, means: number[], p: number): number[] {
  const acc = new Array<number>(p).fill(0);
  for (const r of x) {
    for (let j = 0; j < p; j += 1) acc[j] = at(acc, j) + (at(r, j) - at(means, j)) ** 2;
  }
  // A constant column gets std 1 so it standardises to 0 and receives a 0 coefficient.
  return acc.map((s) => {
    const sd = Math.sqrt(s / x.length);
    return sd > 1e-12 ? sd : 1;
  });
}

export function standardize(x: Matrix, means: number[], stds: number[]): Matrix {
  return x.map((r) => r.map((v, j) => (v - at(means, j)) / at(stds, j)));
}

/** Closed-form ridge β = (ZᵀZ + λI)⁻¹Zᵀy on standardised features and centred target. */
export function fitRidge(x: Matrix, y: Vector, lambda: number): RidgeModel {
  const n = x.length;
  if (n === 0 || y.length !== n) throw new RangeError('fitRidge: need n ≥ 1 rows and matching y');
  if (!(lambda >= 0)) throw new RangeError('fitRidge: lambda must be ≥ 0');
  const p = row(x, 0).length;
  const means = columnMeans(x, p);
  const stds = columnStds(x, means, p);
  const z = standardize(x, means, stds);
  const intercept = y.reduce((a, b) => a + b, 0) / n;
  const yc = y.map((v) => v - intercept);
  const zt = transpose(z);
  const gram = addDiagonal(matmul(zt, z), lambda);
  const rhs = matvec(zt, yc);
  const coefficients = solve(gram, rhs);
  return { coefficients, intercept, means, stds, lambda, n };
}

export function predict(model: RidgeModel, features: readonly number[]): number {
  if (features.length !== model.coefficients.length) throw new RangeError('predict: wrong feature count');
  let s = model.intercept;
  for (let j = 0; j < features.length; j += 1) {
    s += model.coefficients[j] === undefined ? 0 : at(model.coefficients, j) * ((at(features, j) - at(model.means, j)) / at(model.stds, j));
  }
  return s;
}

/** Coefficients per original unit of each feature (β_j / std_j). */
export function rawCoefficients(model: RidgeModel): number[] {
  return model.coefficients.map((b, j) => b / at(model.stds, j));
}
