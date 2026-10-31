import { describe, expect, it } from 'vitest';
import { MoneyError } from './errors.js';
import {
  absBigint,
  applyBps,
  bigintToUsd,
  clampBigint,
  clampNumber,
  divRound,
  expandExponent,
  floorDiv,
  formatUnits,
  maxBigint,
  minBigint,
  mulBps,
  parseUnits,
  pow10,
  roundTo,
  usdToUnits,
} from './money.js';

describe('parseUnits / formatUnits', () => {
  it('parses decimal strings into smallest units', () => {
    expect(parseUnits('1', 9)).toBe(1_000_000_000n);
    expect(parseUnits('1.5', 6)).toBe(1_500_000n);
    expect(parseUnits('0.000001', 6)).toBe(1n);
    expect(parseUnits('.5', 2)).toBe(50n);
    expect(parseUnits('-2.25', 2)).toBe(-225n);
    expect(parseUnits('  7 ', 0)).toBe(7n);
  });

  it('truncates extra fractional digits toward zero', () => {
    expect(parseUnits('1.23456789', 6)).toBe(1_234_567n);
    expect(parseUnits('-1.9999999', 6)).toBe(-1_999_999n);
    // String(0.30000000000000004) is parsed exactly (18 digits fit), not rounded to 0.3
    expect(parseUnits(0.1 + 0.2, 18)).toBe(300_000_000_000_000_040n);
  });

  it('handles numbers, including exponent notation and 1e24', () => {
    expect(parseUnits(1e24, 0)).toBe(10n ** 24n);
    expect(parseUnits(1e24, 18)).toBe(10n ** 42n);
    expect(parseUnits(1.5e-7, 9)).toBe(150n);
    expect(parseUnits('1e24', 6)).toBe(10n ** 30n);
    expect(parseUnits(150.25, 9)).toBe(150_250_000_000n);
  });

  it('expands exponent strings', () => {
    expect(expandExponent('1e+24')).toBe('1000000000000000000000000');
    expect(expandExponent('1.5e-7')).toBe('0.00000015');
    expect(expandExponent('-2.5e3')).toBe('-2500');
    expect(expandExponent('12.345e1')).toBe('123.45');
    expect(expandExponent('42')).toBe('42');
  });

  it('formats smallest units, trimming zeros and truncating fraction digits', () => {
    expect(formatUnits(1_000_000_000n, 9)).toBe('1');
    expect(formatUnits(1_500_000n, 6)).toBe('1.5');
    expect(formatUnits(1n, 6)).toBe('0.000001');
    expect(formatUnits(123_456_789n, 6, 2)).toBe('123.45');
    expect(formatUnits(-225n, 2)).toBe('-2.25');
    expect(formatUnits(0n, 18)).toBe('0');
    expect(formatUnits(-1n, 6, 2)).toBe('0');
    expect(formatUnits(42n, 0)).toBe('42');
  });

  it('round-trips, including very large values', () => {
    for (const s of [
      '0',
      '1',
      '123.456',
      '0.000000001',
      '1000000000000000000000000',
      '98765.4321',
    ]) {
      expect(formatUnits(parseUnits(s, 18), 18)).toBe(s);
    }
    const big = 10n ** 24n + 7n;
    expect(parseUnits(formatUnits(big, 9), 9)).toBe(big);
  });

  it('rejects garbage, NaN and bad decimals', () => {
    expect(() => parseUnits('abc', 6)).toThrow(MoneyError);
    expect(() => parseUnits('', 6)).toThrow(MoneyError);
    expect(() => parseUnits('.', 6)).toThrow(MoneyError);
    expect(() => parseUnits(Number.NaN, 6)).toThrow(MoneyError);
    expect(() => parseUnits(Number.POSITIVE_INFINITY, 6)).toThrow(MoneyError);
    expect(() => parseUnits('1', -1)).toThrow(MoneyError);
    expect(() => parseUnits('1', 1.5)).toThrow(MoneyError);
    expect(() => parseUnits('1', 100)).toThrow(MoneyError);
    expect(() => formatUnits(1n, 6, -1)).toThrow(MoneyError);
    expect(() => pow10(-2)).toThrow(MoneyError);
  });
});

describe('bps and division helpers', () => {
  it('mulBps floors and supports fractional bps', () => {
    expect(mulBps(1_000_000n, 25)).toBe(2_500n);
    expect(mulBps(1_000_000n, 2.5)).toBe(250n);
    expect(mulBps(999n, 1)).toBe(0n);
    expect(mulBps(-999n, 1)).toBe(-1n);
    expect(mulBps(10n ** 24n, 30)).toBe(3n * 10n ** 21n);
    expect(() => mulBps(1n, Number.NaN)).toThrow(MoneyError);
  });

  it('applyBps adds or subtracts', () => {
    expect(applyBps(10_000n, 30)).toBe(10_030n);
    expect(applyBps(10_000n, -30)).toBe(9_970n);
  });

  it('floorDiv rounds toward −∞ and divRound half away from zero', () => {
    expect(floorDiv(7n, 2n)).toBe(3n);
    expect(floorDiv(-7n, 2n)).toBe(-4n);
    expect(floorDiv(7n, -2n)).toBe(-4n);
    expect(floorDiv(-8n, 2n)).toBe(-4n);
    expect(divRound(7n, 2n)).toBe(4n);
    expect(divRound(5n, 2n)).toBe(3n);
    expect(divRound(-5n, 2n)).toBe(-3n);
    expect(divRound(4n, 3n)).toBe(1n);
    expect(() => divRound(1n, 0n)).toThrow(MoneyError);
    expect(() => floorDiv(1n, 0n)).toThrow(MoneyError);
  });
});

describe('usd conversions', () => {
  it('converts units to USD and back', () => {
    expect(bigintToUsd(2_000_000_000n, 9, 150)).toBeCloseTo(300, 9);
    expect(usdToUnits(300, 9, 150)).toBe(2_000_000_000n);
    expect(usdToUnits(1_000, 6, 1)).toBe(1_000_000_000n);
    const units = usdToUnits(1234.5678, 18, 3_000);
    expect(bigintToUsd(units, 18, 3_000)).toBeCloseTo(1234.5678, 6);
  });

  it('guards prices', () => {
    expect(() => usdToUnits(1, 6, 0)).toThrow(MoneyError);
    expect(() => usdToUnits(1, 6, -1)).toThrow(MoneyError);
    expect(() => usdToUnits(Number.NaN, 6, 1)).toThrow(MoneyError);
    expect(() => bigintToUsd(1n, 6, Number.NaN)).toThrow(MoneyError);
  });
});

describe('clamp helpers', () => {
  it('clamps numbers and bigints', () => {
    expect(clampNumber(5, 0, 3)).toBe(3);
    expect(clampNumber(-1, 0, 3)).toBe(0);
    expect(clampNumber(2, 0, 3)).toBe(2);
    expect(clampBigint(5n, 0n, 3n)).toBe(3n);
    expect(clampBigint(-1n, 0n, 3n)).toBe(0n);
    expect(() => clampNumber(1, 3, 0)).toThrow(MoneyError);
    expect(() => clampBigint(1n, 3n, 0n)).toThrow(MoneyError);
    expect(minBigint(1n, 2n)).toBe(1n);
    expect(maxBigint(1n, 2n)).toBe(2n);
    expect(absBigint(-3n)).toBe(3n);
    expect(roundTo(1.23456, 2)).toBe(1.23);
  });
});
