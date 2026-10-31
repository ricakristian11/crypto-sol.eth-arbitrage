import type { OpportunitySnapshot } from './types.js';

export interface BacktestOptions {
  notionalUsd: number;
}

export interface PairStats {
  n: number;
  hitRate: number;
  totalNetUsd: number;
  avgNetBps: number;
}

export interface BacktestResult {
  n: number;
  hitRate: number;
  totalNetUsd: number;
  avgNetBps: number;
  maxDrawdownUsd: number;
  /** mean / std of per-trade net bps (0 when undefined). Not annualised. */
  sharpeLike: number;
  byPair: Record<string, PairStats>;
}

export type Gate = (snapshot: OpportunitySnapshot) => boolean;

export const EMPTY_BACKTEST: BacktestResult = {
  n: 0,
  hitRate: 0,
  totalNetUsd: 0,
  avgNetBps: 0,
  maxDrawdownUsd: 0,
  sharpeLike: 0,
  byPair: {},
};

/** Peak-to-trough drawdown of a cumulative PnL path starting at 0. */
export function maxDrawdown(cumulative: readonly number[]): number {
  let peak = 0;
  let worst = 0;
  for (const v of cumulative) {
    if (v > peak) peak = v;
    if (peak - v > worst) worst = peak - v;
  }
  return worst;
}

/**
 * Replays realised OpportunitySnapshots through `gate` and scores the selected ones at `notionalUsd`.
 * Shared by LLM rules and the regression model so their numbers are comparable (ARCHITECTURE §3.8).
 */
export function backtest(
  snapshots: readonly OpportunitySnapshot[],
  gate: Gate,
  opts: BacktestOptions,
): BacktestResult {
  if (!(opts.notionalUsd > 0)) throw new RangeError('notionalUsd must be > 0');
  const selected = snapshots
    .filter((s) => s.realizedNetBps !== null && gate(s))
    .sort((a, b) => a.ts - b.ts);
  if (selected.length === 0) return { ...EMPTY_BACKTEST, byPair: {} };

  const byPair: Record<string, PairStats> = {};
  const curve: number[] = [];
  let cumulative = 0;
  let wins = 0;
  let sumBps = 0;
  let sumSqBps = 0;
  for (const s of selected) {
    const bps = s.realizedNetBps ?? 0;
    const usd = (bps / 10_000) * opts.notionalUsd;
    cumulative += usd;
    curve.push(cumulative);
    if (bps > 0) wins += 1;
    sumBps += bps;
    sumSqBps += bps * bps;
    const pair = byPair[s.pairKey] ?? { n: 0, hitRate: 0, totalNetUsd: 0, avgNetBps: 0 };
    const pairWins = pair.hitRate * pair.n + (bps > 0 ? 1 : 0);
    const pairBps = pair.avgNetBps * pair.n + bps;
    pair.n += 1;
    pair.hitRate = pairWins / pair.n;
    pair.totalNetUsd += usd;
    pair.avgNetBps = pairBps / pair.n;
    byPair[s.pairKey] = pair;
  }
  const n = selected.length;
  const avg = sumBps / n;
  const variance = Math.max(0, sumSqBps / n - avg * avg);
  const std = Math.sqrt(variance);
  return {
    n,
    hitRate: wins / n,
    totalNetUsd: cumulative,
    avgNetBps: avg,
    maxDrawdownUsd: maxDrawdown(curve),
    sharpeLike: n < 2 || std === 0 ? 0 : avg / std,
    byPair,
  };
}
