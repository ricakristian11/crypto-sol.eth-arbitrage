import { describe, expect, it } from 'vitest';
import type { PatternRule } from '../rules/schema.js';
import { DEFAULT_LR_THRESHOLD_BPS, DEFAULT_SESSION_START_TS, runSimulatedSession, type SessionResult } from './session.js';

const TWO_HOURS = 7_200;
/** Normal runs take 1–3 s per test; v8 coverage instrumentation roughly doubles that. */
const TIMEOUT_MS = 60_000;

function summarize(r: SessionResult): string {
  return JSON.stringify({ trades: r.trades, state: r.state, signal: r.signal, coefficients: r.coefficients }, (_k, v: unknown) =>
    typeof v === 'bigint' ? v.toString() : v,
  );
}

describe('end-to-end simulated session (simulator → opportunities → history → features → ridge → gate → paper)', () => {
  it('Solana, 2 simulated hours at 1 s ticks, seed 42: ≥ 10 trades, win rate in [0.40, 0.80], finite PnL, reproducible', () => {
    const a = runSimulatedSession({ chain: 'solana', seed: 42, ticks: TWO_HOURS, tickMs: 1_000, mode: 'lr' });
    const b = runSimulatedSession({ chain: 'solana', seed: 42, ticks: TWO_HOURS, tickMs: 1_000, mode: 'lr' });
    expect(summarize(a)).toBe(summarize(b));
    expect(a.ticks).toBe(TWO_HOURS);
    expect(a.lastTs).toBe(DEFAULT_SESSION_START_TS + (TWO_HOURS - 1) * 1_000);
    const m = a.state.metrics;
    expect(m.trades).toBeGreaterThanOrEqual(10);
    expect(m.winRate).toBeGreaterThanOrEqual(0.4);
    expect(m.winRate).toBeLessThanOrEqual(0.8);
    expect(Number.isFinite(m.totalNetUsd)).toBe(true);
    expect(Number.isFinite(a.state.pnlUsd)).toBe(true);
    expect(Number.isFinite(m.maxDrawdownUsd)).toBe(true);
    expect(m.wins + m.losses).toBe(m.trades);
    expect(a.trades).toHaveLength(m.trades);
    expect(Object.values(m.byPair).reduce((n, p) => n + p.n, 0)).toBe(m.trades);
    // the walk-forward model trained online on realised outcomes and produced the gate predictions
    expect(a.signal.n).toBeGreaterThan(100);
    expect(a.coefficients).not.toBeNull();
    expect(a.trades.every((t) => t.gate.lrPredBps !== null && t.gate.lrPredBps > DEFAULT_LR_THRESHOLD_BPS)).toBe(true);
    expect(a.trades.every((t) => t.gate.patternIds.length === 0)).toBe(true);
    const statuses = new Set(a.trades.map((t) => t.status));
    expect(statuses.has('filled')).toBe(true);
    expect(statuses.has('failed')).toBe(true);
    expect(a.trades.every((t) => t.settledTs >= t.ts + 600)).toBe(true);
    // every recorded training snapshot has a realised outcome and was observed before the session ended
    expect(a.snapshots.length).toBeGreaterThan(a.signal.n);
    expect(a.snapshots.every((s) => s.realizedNetBps !== null && s.ts + 600 <= a.lastTs)).toBe(true);
    expect(a.ticksWithPositiveNet).toBeGreaterThan(0);
    expect(a.ticksWithPositiveNet / TWO_HOURS).toBeLessThan(0.5);
    expect(a.opportunitiesConsidered).toBeGreaterThanOrEqual(m.trades);
    // a different seed gives a different but still sane run
    const c = runSimulatedSession({ chain: 'solana', seed: 7, ticks: 1_800, keepSnapshots: false });
    expect(summarize(c)).not.toBe(summarize(a));
    expect(c.snapshots).toEqual([]);
  }, TIMEOUT_MS);

  it('Ethereum at one-block latency: a non-integrated searcher trades but mostly fails or loses', () => {
    const a = runSimulatedSession({ chain: 'ethereum', seed: 42, ticks: TWO_HOURS, keepSnapshots: false });
    const b = runSimulatedSession({ chain: 'ethereum', seed: 42, ticks: TWO_HOURS, keepSnapshots: false });
    expect(summarize(a)).toBe(summarize(b));
    const m = a.state.metrics;
    expect(m.trades).toBeGreaterThanOrEqual(10);
    expect(Number.isFinite(m.totalNetUsd)).toBe(true);
    expect(m.winRate).toBeGreaterThanOrEqual(0);
    expect(m.winRate).toBeLessThan(0.4); // see sim/venueProfiles.ts: 12 s re-pricing + 0.4–0.8 fill failure
    const failed = a.trades.filter((t) => t.status === 'failed').length / a.trades.length;
    expect(failed).toBeGreaterThanOrEqual(0.4);
    expect(a.trades.every((t) => t.settledTs >= t.ts + 12_000)).toBe(true);
    expect(a.trades.every((t) => t.chain === 'ethereum')).toBe(true);
  }, TIMEOUT_MS);

  it('runs the rule-gated modes with an active pattern', () => {
    const rule: PatternRule = {
      id: 'rule_wide',
      name: 'wide spread',
      hypothesis: 'test',
      chain: 'any',
      when: { feature: 'spread_bps', op: '>', value: 5 },
      minNetBps: 5,
      maxNotionalUsd: 10_000,
      expectedEdgeBps: 2,
      confidence: 0.5,
    };
    const or = runSimulatedSession({ chain: 'solana', seed: 42, ticks: 1_800, mode: 'lr-or-rules', activeRules: [rule], keepSnapshots: false });
    expect(or.trades.length).toBeGreaterThan(0);
    expect(or.trades.some((t) => t.gate.patternIds.includes('rule_wide'))).toBe(true);
    const and = runSimulatedSession({ chain: 'solana', seed: 42, ticks: 1_800, mode: 'lr-and-rules', activeRules: [rule], keepSnapshots: false });
    expect(and.trades.length).toBeGreaterThan(0);
    expect(and.trades.every((t) => t.gate.patternIds.includes('rule_wide') && t.gate.lrPredBps !== null && t.gate.lrPredBps > DEFAULT_LR_THRESHOLD_BPS)).toBe(true);
    const strict = runSimulatedSession({ chain: 'solana', seed: 42, ticks: 600, mode: 'lr-and-rules', activeRules: [], keepSnapshots: false });
    expect(strict.trades).toEqual([]);
  }, TIMEOUT_MS);
});
