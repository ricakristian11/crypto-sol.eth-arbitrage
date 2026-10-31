import { describe, expect, it } from 'vitest';
import { SingularMatrixError } from '../errors.js';
import {
  addDiagonal,
  at,
  choleskySolve,
  gaussianSolve,
  identity,
  matmul,
  matvec,
  row,
  solve,
  transpose,
  zeros,
} from './linalg.js';

describe('matrix helpers', () => {
  it('builds, transposes and multiplies', () => {
    expect(zeros(2, 3)).toEqual([
      [0, 0, 0],
      [0, 0, 0],
    ]);
    expect(identity(2)).toEqual([
      [1, 0],
      [0, 1],
    ]);
    expect(
      transpose([
        [1, 2, 3],
        [4, 5, 6],
      ]),
    ).toEqual([
      [1, 4],
      [2, 5],
      [3, 6],
    ]);
    expect(transpose([])).toEqual([]);
    expect(
      matmul(
        [
          [1, 2],
          [3, 4],
        ],
        [
          [5, 6],
          [7, 8],
        ],
      ),
    ).toEqual([
      [19, 22],
      [43, 50],
    ]);
    expect(
      matmul(
        [[0, 1]],
        [
          [2, 3],
          [4, 5],
        ],
      ),
    ).toEqual([[4, 5]]);
    expect(
      matvec(
        [
          [1, 2],
          [3, 4],
        ],
        [1, 1],
      ),
    ).toEqual([3, 7]);
    expect(
      addDiagonal(
        [
          [1, 2],
          [3, 4],
        ],
        10,
      ),
    ).toEqual([
      [11, 2],
      [3, 14],
    ]);
    expect(at([7, 8], 1)).toBe(8);
    expect(row([[1], [2]], 1)).toEqual([2]);
  });

  it('guards shapes and indices', () => {
    expect(() => at([1], 3)).toThrow(RangeError);
    expect(() => row([[1]], 2)).toThrow(RangeError);
    expect(() => transpose([[1, 2], [3]])).toThrow(RangeError);
    expect(() => matmul([[1, 2]], [[1, 2]])).toThrow(RangeError);
    expect(() => matvec([[1, 2]], [1])).toThrow(RangeError);
    expect(() => choleskySolve([[1]], [1, 2])).toThrow(RangeError);
    expect(() => gaussianSolve([[1]], [1, 2])).toThrow(RangeError);
  });
});

describe('solvers', () => {
  it('cholesky solves SPD systems and returns null otherwise', () => {
    // 4x + 2y = 2, 2x + 3y = 1 → x = 0.5, y = 0
    const x = choleskySolve(
      [
        [4, 2],
        [2, 3],
      ],
      [2, 1],
    )!;
    expect(x[0]).toBeCloseTo(0.5, 12);
    expect(x[1]).toBeCloseTo(0, 12);
    expect(
      choleskySolve(
        [
          [1, 2],
          [2, 1],
        ],
        [1, 1],
      ),
    ).toBeNull(); // indefinite
    expect(
      choleskySolve(
        [
          [0, 0],
          [0, 0],
        ],
        [0, 0],
      ),
    ).toBeNull(); // singular
    const spd = [
      [6, 2, 1],
      [2, 5, 2],
      [1, 2, 4],
    ];
    const b = [1, 2, 3];
    const sol = choleskySolve(spd, b)!;
    const back = matvec(spd, sol);
    for (let i = 0; i < 3; i += 1) expect(back[i]).toBeCloseTo(b[i]!, 10);
  });

  it('gaussian elimination solves a known 3×3 system with pivoting', () => {
    // 2x + y − z = 8; −3x − y + 2z = −11; −2x + y + 2z = −3 → (2, 3, −1)
    const x = gaussianSolve(
      [
        [2, 1, -1],
        [-3, -1, 2],
        [-2, 1, 2],
      ],
      [8, -11, -3],
    );
    expect(x[0]).toBeCloseTo(2, 10);
    expect(x[1]).toBeCloseTo(3, 10);
    expect(x[2]).toBeCloseTo(-1, 10);
    // zero on the diagonal forces a row swap
    const y = gaussianSolve(
      [
        [0, 1],
        [1, 0],
      ],
      [5, 7],
    );
    expect(y).toEqual([7, 5]);
  });

  it('throws SingularMatrixError on singular systems', () => {
    expect(() =>
      gaussianSolve(
        [
          [1, 2],
          [2, 4],
        ],
        [1, 2],
      ),
    ).toThrow(SingularMatrixError);
    expect(() =>
      solve(
        [
          [1, 2],
          [2, 4],
        ],
        [1, 2],
      ),
    ).toThrow(SingularMatrixError);
    expect(() => solve([[0]], [1])).toThrow(SingularMatrixError);
  });

  it('solve uses cholesky when SPD and falls back to gaussian elimination otherwise', () => {
    const spd = solve(
      [
        [4, 2],
        [2, 3],
      ],
      [2, 1],
    );
    expect(spd[0]).toBeCloseTo(0.5, 12);
    const indefinite = solve(
      [
        [1, 2],
        [2, 1],
      ],
      [3, 3],
    ); // x = y = 1
    expect(indefinite[0]).toBeCloseTo(1, 12);
    expect(indefinite[1]).toBeCloseTo(1, 12);
    const nonSym = solve(
      [
        [1, 2],
        [3, 4],
      ],
      [5, 6],
    ); // x = −4, y = 4.5
    expect(nonSym[0]).toBeCloseTo(-4, 10);
    expect(nonSym[1]).toBeCloseTo(4.5, 10);
  });
});
