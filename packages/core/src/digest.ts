import { DEFAULT_MAX_QUOTE_AGE_MS, findOpportunities } from './arbitrage.js';
import type { FeatureName } from './features/names.js';
import { FEATURE_NAMES, REGRESSION_FEATURES } from './features/names.js';
import type { History } from './history.js';
import type { SignalMetrics } from './regression/walkForward.js';
import type { Chain, ExecutionClass, PaperTrade } from './types.js';
import { pairKey } from './venues.js';
import {
  MarketDigestSchema,
  type MarketDigestWire,
  type PairDigestWire,
  type TradeDigestWire,
} from './wire.js';

export type MarketDigest = MarketDigestWire;
export type PairDigest = PairDigestWire;
export type TradeDigest = TradeDigestWire;

export interface DigestSignal {
  coefficients: Record<FeatureName, number>;
  intercept: number;
  metrics: SignalMetrics;
}

export interface DigestInput {
  chain: Chain;
  history: History;
  trades: readonly PaperTrade[];
  signal: DigestSignal | null;
  /** Number of most recent history snapshots to summarise. */
  window: number;
  notionalUsd: number;
  rebalanceCostBps: number;
  /** Threshold used for the `aboveMinNet` count (default 5 bps). */
  minNetBps?: number;
  /** How many of the latest trades are listed individually (default 20). */
  maxRecentTrades?: number;
  /** Quote freshness for the pair scan (default per chain). */
  maxQuoteAgeMs?: number;
}

export const DEFAULT_DIGEST_MIN_NET_BPS = 5;
export const DEFAULT_DIGEST_RECENT_TRADES = 20;

interface Acc {
  buyVenue: string;
  sellVenue: string;
  executionClass: ExecutionClass;
  n: number;
  spreadSum: number;
  spreadSq: number;
  spreadMax: number;
  netSum: number;
  netSq: number;
  netMax: number;
  breakevenSum: number;
  positive: number;
  aboveMin: number;
}

function hourUtc(ts: number): number {
  return new Date(ts).getUTCHours();
}

function stats(
  sum: number,
  sq: number,
  max: number,
  n: number,
): { mean: number; std: number; max: number } {
  if (n === 0) return { mean: 0, std: 0, max: 0 };
  const mean = sum / n;
  return { mean, std: Math.sqrt(Math.max(0, sq / n - mean * mean)), max };
}

/**
 * Summarises the last `window` history snapshots per ordered venue pair (spread and net statistics, fee
 * hurdle, positive-net counts), the hour-of-day profile of positive-net observations, the paper trade
 * log and the current regression coefficients (docs/LLM_PATTERNS.md step 1). Raw ticks are never
 * included. The output is validated against `MarketDigestSchema`, whose only strings are registry
 * enums, so nothing free-form from a feed can reach the model (docs/SECURITY.md §3.6).
 */
export function buildDigest(input: DigestInput): MarketDigest {
  if (!Number.isInteger(input.window) || input.window <= 0)
    throw new RangeError('window must be a positive integer');
  if (!(input.notionalUsd > 0)) throw new RangeError('notionalUsd must be > 0');
  const minNetBps = input.minNetBps ?? DEFAULT_DIGEST_MIN_NET_BPS;
  const maxRecent = input.maxRecentTrades ?? DEFAULT_DIGEST_RECENT_TRADES;
  const maxQuoteAgeMs = input.maxQuoteAgeMs ?? DEFAULT_MAX_QUOTE_AGE_MS[input.chain];
  const snapshots = input.history.window(input.window);
  const acc = new Map<string, Acc>();
  const hours = new Array<number>(24).fill(0);

  for (const snap of snapshots) {
    const opps = findOpportunities(snap.quotes, {
      notionalUsd: input.notionalUsd,
      rebalanceCostBps: input.rebalanceCostBps,
      maxQuoteAgeMs,
      now: snap.ts,
    });
    for (const opp of opps) {
      const key = pairKey(opp.buyVenue, opp.sellVenue);
      let a = acc.get(key);
      if (a === undefined) {
        a = {
          buyVenue: opp.buyVenue,
          sellVenue: opp.sellVenue,
          executionClass: opp.executionClass,
          n: 0,
          spreadSum: 0,
          spreadSq: 0,
          spreadMax: Number.NEGATIVE_INFINITY,
          netSum: 0,
          netSq: 0,
          netMax: Number.NEGATIVE_INFINITY,
          breakevenSum: 0,
          positive: 0,
          aboveMin: 0,
        };
        acc.set(key, a);
      }
      a.n += 1;
      a.spreadSum += opp.midSpreadBps;
      a.spreadSq += opp.midSpreadBps * opp.midSpreadBps;
      a.spreadMax = Math.max(a.spreadMax, opp.midSpreadBps);
      a.netSum += opp.netBps;
      a.netSq += opp.netBps * opp.netBps;
      a.netMax = Math.max(a.netMax, opp.netBps);
      a.breakevenSum += opp.breakevenBps;
      if (opp.netBps > 0) {
        a.positive += 1;
        const h = hourUtc(snap.ts);
        hours[h] = (hours[h] ?? 0) + 1;
      }
      if (opp.netBps > minNetBps) a.aboveMin += 1;
    }
  }

  const pairs: PairDigest[] = [...acc.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, a]) => ({
      buyVenue: a.buyVenue,
      sellVenue: a.sellVenue,
      executionClass: a.executionClass,
      samples: a.n,
      midSpreadBps: stats(a.spreadSum, a.spreadSq, a.spreadMax, a.n),
      netBps: stats(a.netSum, a.netSq, a.netMax, a.n),
      breakevenBps: a.n === 0 ? 0 : a.breakevenSum / a.n,
      positiveNet: a.positive,
      aboveMinNet: a.aboveMin,
    }));

  const chainTrades = input.trades.filter((t) => t.chain === input.chain);
  const recent: TradeDigest[] = chainTrades
    .slice(Math.max(0, chainTrades.length - maxRecent))
    .map((t) => ({
      buyVenue: t.buyVenue,
      sellVenue: t.sellVenue,
      executionClass: t.executionClass,
      status: t.status,
      expectedNetBps: (t.expectedNetUsd / t.notionalUsd) * 10_000,
      realizedNetBps: (t.realizedNetUsd / t.notionalUsd) * 10_000,
      latencyMs: t.latencyMs,
      hourUtc: hourUtc(t.ts),
    }));

  let signal: MarketDigest['signal'] = null;
  if (input.signal !== null) {
    const coefficients: Partial<Record<FeatureName, number>> = {};
    for (const name of FEATURE_NAMES) coefficients[name] = input.signal.coefficients[name];
    signal = {
      coefficients: coefficients as Record<FeatureName, number>,
      intercept: input.signal.intercept,
      metrics: { ...input.signal.metrics },
    };
  }

  const first = snapshots[0];
  const last = snapshots[snapshots.length - 1];
  const digest: MarketDigest = {
    chain: input.chain,
    windowSamples: snapshots.length,
    fromTs: first?.ts ?? 0,
    toTs: last?.ts ?? 0,
    notionalUsd: input.notionalUsd,
    minNetBps,
    rebalanceCostBps: input.rebalanceCostBps,
    pairs,
    hourUtcProfile: hours,
    trades: {
      total: chainTrades.length,
      filled: chainTrades.filter((t) => t.status === 'filled').length,
      reverted: chainTrades.filter((t) => t.status === 'reverted').length,
      failed: chainTrades.filter((t) => t.status === 'failed').length,
      wins: chainTrades.filter((t) => t.realizedNetUsd > 0).length,
      realizedNetUsd: chainTrades.reduce((sum, t) => sum + t.realizedNetUsd, 0),
      recent,
    },
    signal,
    features: [...REGRESSION_FEATURES],
  };
  return MarketDigestSchema.parse(digest);
}
