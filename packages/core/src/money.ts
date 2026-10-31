import { MoneyError } from './errors.js';

export const BPS_PER_UNIT = 10_000;
/** bps are stored with 4 fractional digits when converted to integers (0.0001 bps resolution). */
const BPS_SCALE = 10_000n;
const BPS_DENOMINATOR = BigInt(BPS_PER_UNIT) * BPS_SCALE;
const MAX_DECIMALS = 77;

export function assertDecimals(decimals: number): void {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > MAX_DECIMALS) {
    throw new MoneyError(`invalid decimals: ${String(decimals)}`);
  }
}

export function assertFinite(value: number, what = 'value'): void {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new MoneyError(`${what} must be a finite number, got ${String(value)}`);
  }
}

export function pow10(decimals: number): bigint {
  assertDecimals(decimals);
  return 10n ** BigInt(decimals);
}

/** Expands exponent notation ("1e+24", "1.5e-7") into a plain decimal string. */
export function expandExponent(input: string): string {
  const m = /^([+-]?)(\d+)(?:\.(\d+))?[eE]([+-]?\d+)$/.exec(input);
  if (m === null) return input;
  const sign = m[1] === '-' ? '-' : '';
  const intDigits = m[2] ?? '0';
  const fracDigits = m[3] ?? '';
  const exp = Number(m[4]);
  const digits = intDigits + fracDigits;
  const pointPos = intDigits.length + exp;
  let out: string;
  if (pointPos <= 0) {
    out = `0.${'0'.repeat(-pointPos)}${digits}`;
  } else if (pointPos >= digits.length) {
    out = digits + '0'.repeat(pointPos - digits.length);
  } else {
    out = `${digits.slice(0, pointPos)}.${digits.slice(pointPos)}`;
  }
  return sign + out;
}

function numberToDecimalString(value: number): string {
  assertFinite(value);
  return expandExponent(String(value));
}

/**
 * Parses a decimal string or number into smallest units. Extra fractional digits are truncated
 * toward zero (no rounding), so the result never exceeds the input in magnitude.
 */
export function parseUnits(value: string | number, decimals: number): bigint {
  assertDecimals(decimals);
  const str =
    typeof value === 'number' ? numberToDecimalString(value) : expandExponent(value.trim());
  const m = /^([+-]?)(\d*)(?:\.(\d*))?$/.exec(str);
  const intPart = m?.[2] ?? '';
  const fracPart = m?.[3] ?? '';
  if (m === null || (intPart === '' && fracPart === '')) {
    throw new MoneyError(`cannot parse amount '${String(value)}'`);
  }
  const sign = m[1] === '-' ? -1n : 1n;
  const frac = fracPart.slice(0, decimals).padEnd(decimals, '0');
  return sign * BigInt((intPart === '' ? '0' : intPart) + frac);
}

/** Formats smallest units as a decimal string, trimming trailing zeros; truncates to `maxFractionDigits`. */
export function formatUnits(amount: bigint, decimals: number, maxFractionDigits?: number): string {
  assertDecimals(decimals);
  if (
    maxFractionDigits !== undefined &&
    (!Number.isInteger(maxFractionDigits) || maxFractionDigits < 0)
  ) {
    throw new MoneyError(`invalid maxFractionDigits: ${String(maxFractionDigits)}`);
  }
  const negative = amount < 0n;
  const digits = (negative ? -amount : amount).toString().padStart(decimals + 1, '0');
  const intPart = digits.slice(0, digits.length - decimals);
  let frac = decimals === 0 ? '' : digits.slice(digits.length - decimals);
  if (maxFractionDigits !== undefined) frac = frac.slice(0, maxFractionDigits);
  frac = frac.replace(/0+$/, '');
  const body = frac === '' ? intPart : `${intPart}.${frac}`;
  const isZero = /^[0.]*$/.test(body);
  return negative && !isZero ? `-${body}` : body;
}

/** Floor division (rounds toward −∞), unlike bigint `/` which truncates toward zero. */
export function floorDiv(a: bigint, b: bigint): bigint {
  if (b === 0n) throw new MoneyError('division by zero');
  const q = a / b;
  const r = a % b;
  return r !== 0n && r < 0n !== b < 0n ? q - 1n : q;
}

/** Division rounded half away from zero. */
export function divRound(a: bigint, b: bigint): bigint {
  if (b === 0n) throw new MoneyError('division by zero');
  const negative = a < 0n !== b < 0n;
  const absA = a < 0n ? -a : a;
  const absB = b < 0n ? -b : b;
  const q = (2n * absA + absB) / (2n * absB);
  return negative ? -q : q;
}

/** amount × bps / 1e4, floored. `bps` may be fractional (resolution 0.0001 bps). */
export function mulBps(amount: bigint, bps: number): bigint {
  assertFinite(bps, 'bps');
  const scaled = BigInt(Math.round(bps * Number(BPS_SCALE)));
  return floorDiv(amount * scaled, BPS_DENOMINATOR);
}

/** amount × (1 + bps/1e4), floored. Negative bps subtracts. */
export function applyBps(amount: bigint, bps: number): bigint {
  return amount + mulBps(amount, bps);
}

export function bigintToUsd(amount: bigint, decimals: number, priceUsd: number): number {
  assertFinite(priceUsd, 'priceUsd');
  return Number(formatUnits(amount, decimals)) * priceUsd;
}

/** ARCHITECTURE §3.1 name for `bigintToUsd`: `toUsd(amount, decimals, priceUsd)`. */
export const toUsd = bigintToUsd;

/** USD → smallest units of a token priced at `priceUsd`; truncates toward zero. */
export function usdToUnits(usd: number, decimals: number, priceUsd: number): bigint {
  assertFinite(usd, 'usd');
  assertFinite(priceUsd, 'priceUsd');
  if (priceUsd <= 0) throw new MoneyError(`priceUsd must be > 0, got ${String(priceUsd)}`);
  return parseUnits(usd / priceUsd, decimals);
}

export function clampNumber(value: number, lo: number, hi: number): number {
  if (lo > hi) throw new MoneyError('clamp: lo > hi');
  return value < lo ? lo : value > hi ? hi : value;
}

export function clampBigint(value: bigint, lo: bigint, hi: bigint): bigint {
  if (lo > hi) throw new MoneyError('clamp: lo > hi');
  return value < lo ? lo : value > hi ? hi : value;
}

export function minBigint(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

export function maxBigint(a: bigint, b: bigint): bigint {
  return a > b ? a : b;
}

export function absBigint(a: bigint): bigint {
  return a < 0n ? -a : a;
}

export function bpsToFraction(bps: number): number {
  return bps / BPS_PER_UNIT;
}

export function fractionToBps(fraction: number): number {
  return fraction * BPS_PER_UNIT;
}

/** Rounds a float to `digits` decimals; used for display-only numbers in wire payloads. */
export function roundTo(value: number, digits: number): number {
  const f = 10 ** digits;
  return Math.round(value * f) / f;
}
