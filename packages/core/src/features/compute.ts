import { evaluatePair } from '../arbitrage.js';
import { DEFAULT_REBALANCE_COST_BPS } from '../arbitrage.js';
import type { History } from '../history.js';
import type { VenueQuote } from '../types.js';
import { executionClassFor, getVenue, parsePairKey } from '../venues.js';
import type { FeatureVector } from './names.js';

export interface FeatureOptions {
  /** Notional used for net_bps and gas_bps (default 1 000 USD). */
  notionalUsd?: number;
  rebalanceCostBps?: number;
  /** Current regression prediction, if any (0 when absent). */
  lrPredBps?: number | null;
  /** Known timestamp of the last positive-net opportunity for this pair (skips the history scan). */
  lastOppTs?: number | null;
  /** How many samples to scan back for secs_since_last_opp (default 120). */
  lookback?: number;
}

export const DEFAULT_NOTIONAL_USD = 1_000;
/** Reported when no positive-net opportunity was found within the lookback window. */
export const SECS_SINCE_LAST_OPP_CAP = 3_600;
const STATS_WINDOW = 20;
const MEAN_WINDOW = 5;
const DEFAULT_LOOKBACK = 120;
/** A spread std below this fraction of max(1, |mean|) is float noise on a constant series. */
const ZERO_STD_REL_TOL = 1e-9;

interface PairSample {
  ts: number;
  spreadBps: number;
  netBps: number;
  mid: number;
  gasBps: number;
  quoteAgeMs: number;
}

function mean(values: readonly number[]): number {
  return values.length === 0 ? 0 : values.reduce((a, b) => a + b, 0) / values.length;
}

/** Population standard deviation. */
function std(values: readonly number[]): number {
  if (values.length < 2) return 0;
  const m = mean(values);
  return Math.sqrt(mean(values.map((v) => (v - m) ** 2)));
}

function hourUtc(ts: number): number {
  const d = new Date(ts);
  return d.getUTCHours() + d.getUTCMinutes() / 60 + d.getUTCSeconds() / 3600;
}

function findQuote(quotes: readonly VenueQuote[], venue: string): VenueQuote | undefined {
  return quotes.find((q) => q.venue === venue);
}

/**
 * Computes the feature vector for `pairKey` (buyVenue->sellVenue) using only history samples with
 * ts ≤ now. Returns null when the latest sample lacks a quote for either venue.
 */
export function computeFeatures(
  history: History,
  pairKey: string,
  now: number,
  options: FeatureOptions = {},
): FeatureVector | null {
  const parsed = parsePairKey(pairKey);
  if (parsed === null) return null;
  const notionalUsd = options.notionalUsd ?? DEFAULT_NOTIONAL_USD;
  const rebalanceCostBps = options.rebalanceCostBps ?? DEFAULT_REBALANCE_COST_BPS;
  const lookback = Math.max(STATS_WINDOW, options.lookback ?? DEFAULT_LOOKBACK);
  const buyVenue = getVenue(history.chain, parsed.buyVenue);
  const sellVenue = getVenue(history.chain, parsed.sellVenue);
  const executionClass = executionClassFor(buyVenue, sellVenue);

  const snapshots = history.window(lookback, now);
  const latest = snapshots[snapshots.length - 1];
  if (latest === undefined) return null;
  if (findQuote(latest.quotes, parsed.buyVenue) === undefined) return null;
  if (findQuote(latest.quotes, parsed.sellVenue) === undefined) return null;

  const samples: PairSample[] = [];
  for (const snap of snapshots) {
    const buy = findQuote(snap.quotes, parsed.buyVenue);
    const sell = findQuote(snap.quotes, parsed.sellVenue);
    if (buy === undefined || sell === undefined) continue;
    const opp = evaluatePair(buy, sell, {
      notionalUsd,
      rebalanceCostBps,
      executionClass,
      now: snap.ts,
    });
    samples.push({
      ts: snap.ts,
      spreadBps: opp.grossBps,
      netBps: opp.netBps,
      mid: (buy.mid + sell.mid) / 2,
      gasBps: ((buy.fee.networkFeeUsd + sell.fee.networkFeeUsd) / notionalUsd) * 10_000,
      quoteAgeMs: Math.max(0, now - Math.min(buy.ts, sell.ts)),
    });
  }
  const current = samples[samples.length - 1];
  if (current === undefined) return null;

  const recent20 = samples.slice(-STATS_WINDOW);
  const spreads20 = recent20.map((s) => s.spreadBps);
  const spreads5 = samples.slice(-MEAN_WINDOW).map((s) => s.spreadBps);
  const sd20 = std(spreads20);
  const mean20 = mean(spreads20);
  // Relative tolerance, not `=== 0`: the mean of N identical values is often one ulp off the value,
  // which makes the std a tiny non-zero number and the z-score exactly ±1 on a constant series.
  const spreadZ =
    sd20 <= ZERO_STD_REL_TOL * Math.max(1, Math.abs(mean20))
      ? 0
      : (current.spreadBps - mean20) / sd20;

  const prev1 = samples[samples.length - 2];
  const ret1 = prev1 === undefined ? 0 : (current.mid / prev1.mid - 1) * 10_000;
  const prev5 = samples[Math.max(0, samples.length - 1 - MEAN_WINDOW)];
  const ret5 =
    prev5 === undefined || prev5 === current ? 0 : (current.mid / prev5.mid - 1) * 10_000;
  const returns20: number[] = [];
  for (let i = 1; i < recent20.length; i += 1) {
    const a = recent20[i - 1];
    const b = recent20[i];
    if (a !== undefined && b !== undefined) returns20.push((b.mid / a.mid - 1) * 10_000);
  }

  let secsSinceLastOpp = SECS_SINCE_LAST_OPP_CAP;
  const known = options.lastOppTs;
  if (known !== undefined && known !== null && known <= now) {
    secsSinceLastOpp = Math.min(SECS_SINCE_LAST_OPP_CAP, (now - known) / 1000);
  } else {
    for (let i = samples.length - 2; i >= 0; i -= 1) {
      const s = samples[i];
      if (s !== undefined && s.netBps > 0) {
        secsSinceLastOpp = Math.min(SECS_SINCE_LAST_OPP_CAP, (now - s.ts) / 1000);
        break;
      }
    }
  }

  return {
    spread_bps: current.spreadBps,
    net_bps: current.netBps,
    spread_z_20: spreadZ,
    spread_mean_5: mean(spreads5),
    mid_ret_1: ret1,
    mid_ret_5: ret5,
    vol_20: std(returns20),
    gas_bps: current.gasBps,
    hour_utc: hourUtc(now),
    secs_since_last_opp: secsSinceLastOpp,
    quote_age_ms: current.quoteAgeMs,
    lr_pred_bps: options.lrPredBps ?? 0,
  };
}
