import { FeedParseError } from '../errors.js';

/**
 * SECURITY.md §3.3: exchange prices arrive as strings or numbers; convert explicitly and range-check
 * (finite, > 0) before use. Throws FeedParseError so the caller counts and ignores the frame.
 */
export function toPositiveNumber(value: unknown, what: string): number {
  let n: number;
  if (typeof value === 'number') n = value;
  else if (typeof value === 'string' && value.trim() !== '') n = Number(value);
  else n = Number.NaN;
  if (!Number.isFinite(n) || n <= 0) {
    throw new FeedParseError(`${what} must be a finite positive number, got ${String(value)}`);
  }
  return n;
}

/** Finite number ≥ 0 (TVL, fee rates). */
export function toNonNegativeNumber(value: unknown, what: string): number {
  let n: number;
  if (typeof value === 'number') n = value;
  else if (typeof value === 'string' && value.trim() !== '') n = Number(value);
  else n = Number.NaN;
  if (!Number.isFinite(n) || n < 0) {
    throw new FeedParseError(`${what} must be a finite non-negative number, got ${String(value)}`);
  }
  return n;
}

/** Median of a non-empty list (average of the two middle values for even counts); null when empty. */
export function medianNumber(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const k = Math.floor(sorted.length / 2);
  const hi = sorted[k];
  const lo = sorted[k - 1];
  if (hi === undefined) return null;
  return sorted.length % 2 === 1 || lo === undefined ? hi : (lo + hi) / 2;
}

/** Median of bigints (lower middle for even counts, so the result is an actual sample); null when empty. */
export function medianBigint(values: readonly bigint[]): bigint | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const k = Math.floor(sorted.length / 2);
  const hi = sorted[k];
  const lo = sorted[k - 1];
  if (hi === undefined) return null;
  return sorted.length % 2 === 1 || lo === undefined ? hi : (lo + hi) / 2n;
}

/** Nearest-rank percentile (p in [0, 1]) of bigints; null when empty. */
export function percentileBigint(values: readonly bigint[], p: number): bigint | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const clamped = Math.min(1, Math.max(0, p));
  const rank = Math.max(1, Math.ceil(clamped * sorted.length));
  const value = sorted[rank - 1];
  return value === undefined ? null : value;
}
