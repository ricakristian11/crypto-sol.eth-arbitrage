/**
 * Number formatting for the dashboard. One rule set, used everywhere: USD with 2 decimals, bps with
 * 1 decimal, percentages with 1 decimal. A fixed `en-US` locale keeps output deterministic in tests.
 */
const usd = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});
const oneDp = new Intl.NumberFormat('en-US', {
  minimumFractionDigits: 1,
  maximumFractionDigits: 1,
});
const twoDp = new Intl.NumberFormat('en-US', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});
const integer = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });

export const EM_DASH = '—';

function isNum(v: number | null | undefined): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

/** `$1,234.56`; negatives as `-$12.34`. Null/NaN render as an em dash. */
export function fmtUsd(v: number | null | undefined): string {
  if (!isNum(v)) return EM_DASH;
  return usd.format(Object.is(v, -0) ? 0 : v);
}

/** `+$12.34` / `-$12.34` / `$0.00`: for PnL and deltas. */
export function fmtUsdSigned(v: number | null | undefined): string {
  if (!isNum(v)) return EM_DASH;
  if (v > 0) return `+${usd.format(v)}`;
  return usd.format(Object.is(v, -0) ? 0 : v);
}

/** `12.3 bps`. */
export function fmtBps(v: number | null | undefined): string {
  if (!isNum(v)) return EM_DASH;
  return `${oneDp.format(Object.is(v, -0) ? 0 : v)} bps`;
}

/** `+12.3 bps` / `-4.0 bps`. */
export function fmtBpsSigned(v: number | null | undefined): string {
  if (!isNum(v)) return EM_DASH;
  if (v > 0) return `+${oneDp.format(v)} bps`;
  return `${oneDp.format(Object.is(v, -0) ? 0 : v)} bps`;
}

/** Fraction (0..1) → `57.0%`. */
export function fmtPct(fraction: number | null | undefined): string {
  if (!isNum(fraction)) return EM_DASH;
  return `${oneDp.format(fraction * 100)}%`;
}

export function fmtInt(v: number | null | undefined): string {
  if (!isNum(v)) return EM_DASH;
  return integer.format(v);
}

/** Plain decimal with 2 dp (for prices, ratios and R²-style statistics). */
export function fmtNum(v: number | null | undefined, dp: 1 | 2 = 2): string {
  if (!isNum(v)) return EM_DASH;
  return (dp === 1 ? oneDp : twoDp).format(Object.is(v, -0) ? 0 : v);
}

/** Milliseconds → `0.4 s`, `12 s`, `3.2 min`, `1.5 h`. */
export function fmtAge(ms: number | null | undefined): string {
  if (!isNum(ms) || ms < 0) return EM_DASH;
  if (ms < 10_000) return `${oneDp.format(ms / 1000)} s`;
  if (ms < 60_000) return `${integer.format(Math.round(ms / 1000))} s`;
  if (ms < 3_600_000) return `${oneDp.format(ms / 60_000)} min`;
  return `${oneDp.format(ms / 3_600_000)} h`;
}

/** Latency in ms → `612 ms` or `12.0 s`. */
export function fmtMs(ms: number | null | undefined): string {
  if (!isNum(ms) || ms < 0) return EM_DASH;
  if (ms < 1000) return `${integer.format(Math.round(ms))} ms`;
  return `${oneDp.format(ms / 1000)} s`;
}

/**
 * Decimal-integer string in smallest units → human amount with `dp` decimals, using bigint
 * arithmetic only (no float drift on balances). `"5000000000"` with 9 decimals → `"5.0000"`.
 */
export function fmtUnits(amount: string, decimals: number, dp = 4): string {
  if (!/^-?\d+$/.test(amount)) return EM_DASH;
  const negative = amount.startsWith('-');
  const digits = negative ? amount.slice(1) : amount;
  const padded = digits.padStart(decimals + 1, '0');
  const intPart = padded.slice(0, padded.length - decimals) || '0';
  const fracPart = padded.slice(padded.length - decimals);
  const shownFrac = dp === 0 ? '' : fracPart.slice(0, dp).padEnd(dp, '0');
  const withSep = integer.format(BigInt(intPart));
  const body = shownFrac === '' ? withSep : `${withSep}.${shownFrac}`;
  const isZero = /^[0.,]*$/.test(body);
  return negative && !isZero ? `-${body}` : body;
}

/** Epoch ms → `HH:MM:SS` in local time (`en-GB` gives a 24 h clock). */
export function fmtClock(ts: number | null | undefined): string {
  if (!isNum(ts)) return EM_DASH;
  return new Date(ts).toLocaleTimeString('en-GB', { hour12: false });
}

/** Epoch ms → `HH:MM` for axis ticks. */
export function fmtClockShort(ts: number | null | undefined): string {
  if (!isNum(ts)) return EM_DASH;
  return new Date(ts).toLocaleTimeString('en-GB', {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
  });
}

/** Epoch ms → `2026-10-31 14:03` local, for pattern provenance. */
export function fmtDateTime(ts: number | null | undefined): string {
  if (!isNum(ts)) return EM_DASH;
  const d = new Date(ts);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${String(d.getFullYear())}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Token counts → `12.3k` / `1.2M` (LLM usage display). */
export function fmtTokens(n: number | null | undefined): string {
  if (!isNum(n)) return EM_DASH;
  if (n < 1000) return integer.format(n);
  if (n < 1_000_000) return `${oneDp.format(n / 1000)}k`;
  return `${oneDp.format(n / 1_000_000)}M`;
}

/** USD cost with 4 decimals (LLM runs cost cents). */
export function fmtUsdFine(v: number | null | undefined): string {
  if (!isNum(v)) return EM_DASH;
  return `$${v.toFixed(4)}`;
}
