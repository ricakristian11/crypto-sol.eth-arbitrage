import { describe, expect, it } from 'vitest';
import {
  EM_DASH,
  fmtAge,
  fmtBps,
  fmtBpsSigned,
  fmtInt,
  fmtMs,
  fmtNum,
  fmtPct,
  fmtTokens,
  fmtUnits,
  fmtUsd,
  fmtUsdFine,
  fmtUsdSigned,
  usdSign,
} from './format.js';

describe('USD formatting (2 dp)', () => {
  it('formats with grouping and two decimals', () => {
    expect(fmtUsd(1234.5)).toBe('$1,234.50');
    expect(fmtUsd(0)).toBe('$0.00');
    expect(fmtUsd(-0)).toBe('$0.00');
    expect(fmtUsd(-12.345)).toBe('-$12.35');
  });
  it('signs PnL values', () => {
    expect(fmtUsdSigned(12.3)).toBe('+$12.30');
    expect(fmtUsdSigned(-1.2)).toBe('-$1.20');
    expect(fmtUsdSigned(0)).toBe('$0.00');
  });
  it('renders missing values as an em dash', () => {
    expect(fmtUsd(null)).toBe(EM_DASH);
    expect(fmtUsd(undefined)).toBe(EM_DASH);
    expect(fmtUsd(Number.NaN)).toBe(EM_DASH);
    expect(fmtUsdSigned(Number.POSITIVE_INFINITY)).toBe(EM_DASH);
  });
  it('uses four decimals for LLM cost', () => {
    expect(fmtUsdFine(0.01234)).toBe('$0.0123');
    expect(fmtUsdFine(null)).toBe(EM_DASH);
  });
});

describe('bps formatting (1 dp)', () => {
  it('rounds to one decimal', () => {
    expect(fmtBps(12.34)).toBe('12.3 bps');
    expect(fmtBps(7)).toBe('7.0 bps');
    expect(fmtBps(-0)).toBe('0.0 bps');
  });
  it('signs net values', () => {
    expect(fmtBpsSigned(8.26)).toBe('+8.3 bps');
    expect(fmtBpsSigned(-4)).toBe('-4.0 bps');
    expect(fmtBpsSigned(0)).toBe('0.0 bps');
    expect(fmtBpsSigned(null)).toBe(EM_DASH);
  });
});

describe('percentages, integers, decimals', () => {
  it('turns a fraction into a percentage with one decimal', () => {
    expect(fmtPct(0.5712)).toBe('57.1%');
    expect(fmtPct(1)).toBe('100.0%');
    expect(fmtPct(null)).toBe(EM_DASH);
  });
  it('formats integers with grouping', () => {
    expect(fmtInt(1234567)).toBe('1,234,567');
    expect(fmtInt(2.6)).toBe('3');
  });
  it('formats decimals at one or two places', () => {
    expect(fmtNum(0.123)).toBe('0.12');
    expect(fmtNum(0.123, 1)).toBe('0.1');
    expect(fmtNum(-0)).toBe('0.00');
  });
});

describe('durations', () => {
  it('scales ages from seconds to hours', () => {
    expect(fmtAge(420)).toBe('0.4 s');
    expect(fmtAge(12_000)).toBe('12 s');
    expect(fmtAge(192_000)).toBe('3.2 min');
    expect(fmtAge(5_400_000)).toBe('1.5 h');
    expect(fmtAge(-1)).toBe(EM_DASH);
  });
  it('formats latency in ms or s', () => {
    expect(fmtMs(612)).toBe('612 ms');
    expect(fmtMs(12_000)).toBe('12.0 s');
  });
});

describe('smallest-unit amounts', () => {
  it('converts decimal strings with bigint arithmetic', () => {
    expect(fmtUnits('5000000000', 9)).toBe('5.0000');
    expect(fmtUnits('5000610000', 6, 2)).toBe('5,000.61');
    expect(fmtUnits('123', 6)).toBe('0.0001');
    expect(fmtUnits('0', 18)).toBe('0.0000');
    expect(fmtUnits('-1500000', 6, 2)).toBe('-1.50');
    expect(fmtUnits('-1', 6, 2)).toBe('0.00');
    expect(fmtUnits('abc', 6)).toBe(EM_DASH);
  });
  it('handles amounts far beyond the float range exactly', () => {
    expect(fmtUnits('123456789012345678901234567890', 18, 3)).toBe('123,456,789,012.345');
  });
});

describe('values that round to zero carry no sign', () => {
  it('prints an unsigned zero for small negative and positive USD amounts', () => {
    expect(fmtUsd(-0.004)).toBe('$0.00');
    expect(fmtUsdSigned(-0.004)).toBe('$0.00');
    expect(fmtUsdSigned(0.004)).toBe('$0.00');
    expect(fmtUsdSigned(-0.006)).toBe('-$0.01');
    expect(fmtUsdSigned(0.006)).toBe('+$0.01');
    expect(fmtUsdFine(-0.00001)).toBe('$0.0000');
    expect(fmtUsdFine(-0.5)).toBe('-$0.5000');
  });
  it('prints an unsigned zero for small bps values, percentages, integers and decimals', () => {
    expect(fmtBps(-0.04)).toBe('0.0 bps');
    expect(fmtBpsSigned(-0.04)).toBe('0.0 bps');
    expect(fmtBpsSigned(0.04)).toBe('0.0 bps');
    expect(fmtBpsSigned(-0.06)).toBe('-0.1 bps');
    expect(fmtBpsSigned(0.06)).toBe('+0.1 bps');
    expect(fmtPct(-0)).toBe('0.0%');
    expect(fmtPct(-0.0004)).toBe('0.0%');
    expect(fmtInt(-0)).toBe('0');
    expect(fmtInt(-0.4)).toBe('0');
    expect(fmtNum(-0.004)).toBe('0.00');
    expect(fmtNum(-0.04, 1)).toBe('0.0');
  });
  it('reports the sign a USD amount is displayed with', () => {
    expect(usdSign(-0.004)).toBe(0);
    expect(usdSign(0.004)).toBe(0);
    expect(usdSign(-0.006)).toBe(-1);
    expect(usdSign(12)).toBe(1);
  });
});

describe('token counts', () => {
  it('compacts to k and M', () => {
    expect(fmtTokens(950)).toBe('950');
    expect(fmtTokens(12_340)).toBe('12.3k');
    expect(fmtTokens(1_200_000)).toBe('1.2M');
  });
});
