import { SingularMatrixError } from '../errors.js';

export type Matrix = number[][];
export type Vector = number[];

export function at(v: readonly number[], i: number): number {
  const x = v[i];
  if (x === undefined) throw new RangeError(`index ${String(i)} out of range`);
  return x;
}

export function row(m: Matrix, i: number): number[] {
  const r = m[i];
  if (r === undefined) throw new RangeError(`row ${String(i)} out of range`);
  return r;
}

export function zeros(rows: number, cols: number): Matrix {
  return Array.from({ length: rows }, () => new Array<number>(cols).fill(0));
}

export function identity(n: number): Matrix {
  const m = zeros(n, n);
  for (let i = 0; i < n; i += 1) row(m, i)[i] = 1;
  return m;
}

export function transpose(m: Matrix): Matrix {
  const rows = m.length;
  const cols = rows === 0 ? 0 : row(m, 0).length;
  const out = zeros(cols, rows);
  for (let i = 0; i < rows; i += 1) {
    const r = row(m, i);
    if (r.length !== cols) throw new RangeError('ragged matrix');
    for (let j = 0; j < cols; j += 1) row(out, j)[i] = at(r, j);
  }
  return out;
}

export function matmul(a: Matrix, b: Matrix): Matrix {
  const n = a.length;
  const k = n === 0 ? 0 : row(a, 0).length;
  const m = b.length === 0 ? 0 : row(b, 0).length;
  if (b.length !== k) throw new RangeError('matmul: shape mismatch');
  const out = zeros(n, m);
  for (let i = 0; i < n; i += 1) {
    const ai = row(a, i);
    const oi = row(out, i);
    for (let p = 0; p < k; p += 1) {
      const aip = at(ai, p);
      if (aip === 0) continue;
      const bp = row(b, p);
      for (let j = 0; j < m; j += 1) oi[j] = at(oi, j) + aip * at(bp, j);
    }
  }
  return out;
}

export function matvec(a: Matrix, x: Vector): Vector {
  return a.map((r) => {
    if (r.length !== x.length) throw new RangeError('matvec: shape mismatch');
    let s = 0;
    for (let j = 0; j < r.length; j += 1) s += at(r, j) * at(x, j);
    return s;
  });
}

export function addDiagonal(a: Matrix, value: number): Matrix {
  return a.map((r, i) => r.map((v, j) => (i === j ? v + value : v)));
}

/** Solves A x = b for symmetric positive-definite A via Cholesky; null when A is not SPD. */
export function choleskySolve(a: Matrix, b: Vector): Vector | null {
  const n = a.length;
  if (b.length !== n) throw new RangeError('choleskySolve: shape mismatch');
  const l = zeros(n, n);
  for (let i = 0; i < n; i += 1) {
    for (let j = 0; j <= i; j += 1) {
      let s = at(row(a, i), j);
      for (let k = 0; k < j; k += 1) s -= at(row(l, i), k) * at(row(l, j), k);
      if (i === j) {
        if (!(s > 1e-12)) return null;
        row(l, i)[j] = Math.sqrt(s);
      } else {
        row(l, i)[j] = s / at(row(l, j), j);
      }
    }
  }
  const y = new Array<number>(n).fill(0);
  for (let i = 0; i < n; i += 1) {
    let s = at(b, i);
    for (let k = 0; k < i; k += 1) s -= at(row(l, i), k) * at(y, k);
    y[i] = s / at(row(l, i), i);
  }
  const x = new Array<number>(n).fill(0);
  for (let i = n - 1; i >= 0; i -= 1) {
    let s = at(y, i);
    for (let k = i + 1; k < n; k += 1) s -= at(row(l, k), i) * at(x, k);
    x[i] = s / at(row(l, i), i);
  }
  return x;
}

/** Gaussian elimination with partial pivoting; throws SingularMatrixError. */
export function gaussianSolve(a: Matrix, b: Vector): Vector {
  const n = a.length;
  if (b.length !== n) throw new RangeError('gaussianSolve: shape mismatch');
  const m: Matrix = a.map((r, i) => [...r, at(b, i)]);
  for (let col = 0; col < n; col += 1) {
    let pivot = col;
    for (let r = col + 1; r < n; r += 1) {
      if (Math.abs(at(row(m, r), col)) > Math.abs(at(row(m, pivot), col))) pivot = r;
    }
    const pivotValue = at(row(m, pivot), col);
    if (Math.abs(pivotValue) < 1e-12) throw new SingularMatrixError('matrix is singular');
    if (pivot !== col) {
      const tmp = row(m, col);
      m[col] = row(m, pivot);
      m[pivot] = tmp;
    }
    const pr = row(m, col);
    for (let r = col + 1; r < n; r += 1) {
      const rr = row(m, r);
      const f = at(rr, col) / at(pr, col);
      if (f === 0) continue;
      for (let c = col; c <= n; c += 1) rr[c] = at(rr, c) - f * at(pr, c);
    }
  }
  const x = new Array<number>(n).fill(0);
  for (let i = n - 1; i >= 0; i -= 1) {
    const r = row(m, i);
    let s = at(r, n);
    for (let j = i + 1; j < n; j += 1) s -= at(r, j) * at(x, j);
    x[i] = s / at(r, i);
  }
  return x;
}

/** Cholesky when SPD, else Gaussian elimination with partial pivoting. */
export function solve(a: Matrix, b: Vector): Vector {
  return choleskySolve(a, b) ?? gaussianSolve(a, b);
}
