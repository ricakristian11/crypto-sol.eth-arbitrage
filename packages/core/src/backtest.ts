import { fillFailureProbFor, type PaperChainConfig } from './paper/config.js';
import type { OpportunitySnapshot, PairStats } from './types.js';

export type { PairStats };

/** The paper engine's execution model, applied to backtest snapshots as an expected value. */
export interface BacktestExecution {
  /** Chain latency / fill-failure parameters (e.g. `DEFAULT_PAPER_CHAIN_CONFIG.solana`). */
  chain: PaperChainConfig;
}

export interface BacktestOptions {
  notionalUsd: number;
  /**
   * When given, every selected snapshot is scored the way the paper engine would settle it: an atomic
   * pair whose re-priced net is ≤ 0 reverts and loses only its network fees, and the chain's
   * fill-failure probability (which grows with the expected net) turns the outcome into
   * `(1 − p) × filledNet + p × (−networkFees)`. Omitted, the raw re-priced net is scored (an upper bound
   * that no searcher realises). Rule activation uses the execution-aware score.
   */
  execution?: BacktestExecution;
}

/** Per-snapshot expected outcome under the execution model: net bps and win probability. */
export interface ScoredSnapshot {
  netBps: number;
  /** Probability that the trade ends with a positive realised net. */
  winProb: number;
}

/**
 * Scores one snapshot. Without `execution`, netBps is the raw re-priced net and winProb ∈ {0, 1};
 * with it, the atomic-revert clamp and the fill-failure probability are applied as expected values.
 */
export function scoreSnapshot(
  s: OpportunitySnapshot,
  execution?: BacktestExecution,
): ScoredSnapshot {
  const raw = s.realizedNetBps ?? 0;
  if (execution === undefined) return { netBps: raw, winProb: raw > 0 ? 1 : 0 };
  const feeBps = s.networkFeeBps;
  const filled = s.executionClass === 'atomic' && raw <= 0 ? -feeBps : raw;
  const pFail = fillFailureProbFor(execution.chain, s.netBps);
  return {
    netBps: (1 - pFail) * filled + pFail * -feeBps,
    winProb: filled > 0 ? 1 - pFail : 0,
  };
}

export interface BacktestResult {
  n: number;
  /** Fraction of selected snapshots that win (expected fraction under the execution model). */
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
 * Pass `execution` to score with the paper engine's revert / fill-failure model; the result is then
 * comparable to paper metrics (the engine additionally enforces one in-flight execution per pair and
 * per-venue funding, so it trades a subset of what the backtest selects).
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
    const { netBps: bps, winProb } = scoreSnapshot(s, opts.execution);
    const usd = (bps / 10_000) * opts.notionalUsd;
    cumulative += usd;
    curve.push(cumulative);
    wins += winProb;
    sumBps += bps;
    sumSqBps += bps * bps;
    const pair = byPair[s.pairKey] ?? { n: 0, hitRate: 0, totalNetUsd: 0, avgNetBps: 0 };
    const pairWins = pair.hitRate * pair.n + winProb;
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
