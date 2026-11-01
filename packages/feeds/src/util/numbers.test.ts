import { describe, expect, it } from 'vitest';
import { FeedParseError } from '../errors.js';
import {
  medianBigint,
  medianNumber,
  percentileBigint,
  toNonNegativeNumber,
  toPositiveNumber,
} from './numbers.js';

describe('toPositiveNumber / toNonNegativeNumber', () => {
  it('converts strings and numbers explicitly and range-checks them', () => {
    expect(toPositiveNumber('151.23000000', 'bid')).toBe(151.23);
    expect(toPositiveNumber(3012.5, 'ask')).toBe(3012.5);
    expect(toNonNegativeNumber('0', 'tvl')).toBe(0);
    for (const bad of [
      '',
      '  ',
      'abc',
      '-1',
      0,
      -5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      null,
      undefined,
      {},
    ]) {
      expect(() => toPositiveNumber(bad, 'x')).toThrow(FeedParseError);
    }
    expect(() => toNonNegativeNumber(-0.1, 'x')).toThrow(FeedParseError);
  });
});

describe('statistics', () => {
  it('medianNumber / medianBigint', () => {
    expect(medianNumber([])).toBeNull();
    expect(medianNumber([3, 1, 2])).toBe(2);
    expect(medianNumber([4, 1, 3, 2])).toBe(2.5);
    expect(medianBigint([])).toBeNull();
    expect(medianBigint([3n, 1n, 2n])).toBe(2n);
    expect(medianBigint([4n, 1n, 3n, 2n])).toBe(2n);
  });

  it('percentileBigint uses the nearest rank', () => {
    const values = [8n, 1n, 5n, 3n, 7n, 2n, 6n, 4n];
    expect(percentileBigint(values, 0.75)).toBe(6n);
    expect(percentileBigint(values, 0)).toBe(1n);
    expect(percentileBigint(values, 1)).toBe(8n);
    expect(percentileBigint([], 0.5)).toBeNull();
  });
});
