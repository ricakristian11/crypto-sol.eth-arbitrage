import {
  addDiagonal,
  at,
  matmul,
  matvec,
  row,
  solve,
  transpose,
  type Matrix,
  type Vector,
} from './linalg.js';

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

const CONSTANT_EPS = 1e-12;

function columnMeans(x: Matrix, p: number): number[] {
  const means = new Array<number>(p).fill(0);
  for (const r of x) for (let j = 0; j < p; j += 1) means[j] = at(means, j) + at(r, j);
  return means.map((m) => m / x.length);
}

/** Population standard deviation per column (0 for a constant column). */
function columnStds(x: Matrix, means: number[], p: number): number[] {
  const acc = new Array<number>(p).fill(0);
  for (const r of x) {
    for (let j = 0; j < p; j += 1) acc[j] = at(acc, j) + (at(r, j) - at(means, j)) ** 2;
  }
  return acc.map((s) => Math.sqrt(s / x.length));
}

export function standardize(x: Matrix, means: number[], stds: number[]): Matrix {
  return x.map((r) => r.map((v, j) => (v - at(means, j)) / at(stds, j)));
}

/**
 * Closed-form ridge β = (ZᵀZ + λI)⁻¹Zᵀy on standardised features and centred target.
 * A constant column cannot be standardised: it is left out of the solve (so λ = 0 stays well-posed),
 * reported with std 1 and receives a 0 coefficient.
 */
export function fitRidge(x: Matrix, y: Vector, lambda: number): RidgeModel {
  const n = x.length;
  if (n === 0 || y.length !== n) throw new RangeError('fitRidge: need n ≥ 1 rows and matching y');
  if (!(lambda >= 0)) throw new RangeError('fitRidge: lambda must be ≥ 0');
  const p = row(x, 0).length;
  const means = columnMeans(x, p);
  const rawStds = columnStds(x, means, p);
  const active: number[] = [];
  const stds = rawStds.map((sd, j) => {
    if (sd > CONSTANT_EPS) {
      active.push(j);
      return sd;
    }
    return 1;
  });
  const intercept = y.reduce((a, b) => a + b, 0) / n;
  const coefficients = new Array<number>(p).fill(0);
  if (active.length > 0) {
    const z = x.map((r) => active.map((j) => (at(r, j) - at(means, j)) / at(stds, j)));
    const yc = y.map((v) => v - intercept);
    const zt = transpose(z);
    const gram = addDiagonal(matmul(zt, z), lambda);
    const rhs = matvec(zt, yc);
    const beta = solve(gram, rhs);
    active.forEach((j, k) => {
      coefficients[j] = at(beta, k);
    });
  }
  return { coefficients, intercept, means, stds, lambda, n };
}

/**
 * Prediction for one feature row. With `clampSigma`, each standardised input is limited to
 * ±clampSigma before it is weighted: a linear model has no business extrapolating hundreds of sigma
 * outside the window it was fitted on (a near-constant column that suddenly jumps would otherwise
 * decide the whole prediction).
 */
export function predict(
  model: RidgeModel,
  features: readonly number[],
  clampSigma: number = Number.POSITIVE_INFINITY,
): number {
  if (features.length !== model.coefficients.length)
    throw new RangeError('predict: wrong feature count');
  if (!(clampSigma > 0)) throw new RangeError('predict: clampSigma must be > 0');
  let s = model.intercept;
  for (let j = 0; j < features.length; j += 1) {
    const z = (at(features, j) - at(model.means, j)) / at(model.stds, j);
    s += at(model.coefficients, j) * Math.min(clampSigma, Math.max(-clampSigma, z));
  }
  return s;
}

/** Coefficients per original unit of each feature (β_j / std_j). */
export function rawCoefficients(model: RidgeModel): number[] {
  return model.coefficients.map((b, j) => b / at(model.stds, j));
}
