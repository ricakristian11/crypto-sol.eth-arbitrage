import { describe, expect, it } from 'vitest';
import { backtest } from '../backtest.js';
import { DEFAULT_PAPER_CHAIN_CONFIG } from '../paper/config.js';
import type { PatternRule } from '../rules/schema.js';
import type { OpportunitySnapshot, PaperState } from '../types.js';
import {
  DEFAULT_LR_THRESHOLD_BPS,
  DEFAULT_SESSION_START_TS,
  runSimulatedSession,
  type SessionResult,
} from './session.js';

const TWO_HOURS = 7_200;
/** Normal runs take 1–3 s per test; v8 coverage instrumentation roughly doubles that. */
const TIMEOUT_MS = 60_000;
/** ARCHITECTURE §3.5: defaults are tuned so the simulated Solana win rate lands in the 50–65 % band. */
const SOLANA_WIN_BAND = [0.5, 0.65] as const;
/** Researched Solana land rate 40–60 % ⇒ failure rate 0.40–0.60; the tuned defaults sit at its optimistic end. */
const SOLANA_FAIL_BAND = [0.35, 0.5] as const;

function summarize(r: SessionResult): string {
  return JSON.stringify(
    { trades: r.trades, state: r.state, signal: r.signal, coefficients: r.coefficients },
    (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v),
  );
}

function expectNonNegativeLedger(state: PaperState): void {
  for (const [venue, b] of Object.entries(state.balances)) {
    expect(b.base >= 0n, `${venue} base ${b.base.toString()}`).toBe(true);
    expect(b.quote >= 0n, `${venue} quote ${b.quote.toString()}`).toBe(true);
  }
}

/** The same gate the session applied, as a backtest predicate over its recorded snapshots. */
const sessionGate = (s: OpportunitySnapshot): boolean =>
  s.netBps > 5 && s.features.lr_pred_bps > DEFAULT_LR_THRESHOLD_BPS;

function outcomes(r: SessionResult): {
  filledWin: number;
  failRate: number;
  perConsidered: number;
} {
  const filled = r.trades.filter((t) => t.status === 'filled');
  return {
    filledWin:
      filled.length === 0 ? 0 : filled.filter((t) => t.realizedNetUsd > 0).length / filled.length,
    failRate: r.trades.filter((t) => t.status === 'failed').length / r.trades.length,
    perConsidered: r.state.metrics.totalNetUsd / Math.max(1, r.opportunitiesConsidered),
  };
}

describe('end-to-end simulated session (simulator → opportunities → history → features → ridge → gate → paper)', () => {
  it(
    'Solana, 2 simulated hours at 1 s ticks, seed 42: ≥ 10 trades, win rate in the 50–65 % band, finite PnL, reproducible',
    () => {
      const a = runSimulatedSession({
        chain: 'solana',
        seed: 42,
        ticks: TWO_HOURS,
        tickMs: 1_000,
        mode: 'lr',
      });
      const b = runSimulatedSession({
        chain: 'solana',
        seed: 42,
        ticks: TWO_HOURS,
        tickMs: 1_000,
        mode: 'lr',
      });
      expect(summarize(a)).toBe(summarize(b));
      expect(a.ticks).toBe(TWO_HOURS);
      expect(a.lastTs).toBe(DEFAULT_SESSION_START_TS + (TWO_HOURS - 1) * 1_000);
      const m = a.state.metrics;
      expect(m.trades).toBeGreaterThanOrEqual(10);
      expect(m.winRate).toBeGreaterThanOrEqual(SOLANA_WIN_BAND[0]);
      expect(m.winRate).toBeLessThanOrEqual(SOLANA_WIN_BAND[1]);
      expectNonNegativeLedger(a.state);
      expect(Number.isFinite(m.totalNetUsd)).toBe(true);
      expect(Number.isFinite(a.state.pnlUsd)).toBe(true);
      expect(Number.isFinite(m.maxDrawdownUsd)).toBe(true);
      expect(m.wins + m.losses).toBe(m.trades);
      expect(a.trades).toHaveLength(m.trades);
      expect(Object.values(m.byPair).reduce((n, p) => n + p.n, 0)).toBe(m.trades);
      // the walk-forward model trained online on realised outcomes and produced the gate predictions
      expect(a.signal.n).toBeGreaterThan(100);
      expect(a.coefficients).not.toBeNull();
      expect(
        a.trades.every(
          (t) => t.gate.lrPredBps !== null && t.gate.lrPredBps > DEFAULT_LR_THRESHOLD_BPS,
        ),
      ).toBe(true);
      expect(a.trades.every((t) => t.gate.patternIds.length === 0)).toBe(true);
      const statuses = new Set(a.trades.map((t) => t.status));
      expect(statuses.has('filled')).toBe(true);
      expect(statuses.has('failed')).toBe(true);
      expect(a.trades.every((t) => t.settledTs >= t.ts + 600)).toBe(true);
      // every recorded training snapshot has a realised outcome and was observed before the session ended
      expect(a.snapshots.length).toBeGreaterThan(a.signal.n);
      expect(a.snapshots.every((s) => s.realizedNetBps !== null && s.ts + 600 <= a.lastTs)).toBe(
        true,
      );
      expect(a.ticksWithPositiveNet).toBeGreaterThan(0);
      expect(a.ticksWithPositiveNet / TWO_HOURS).toBeLessThan(0.5);
      expect(a.opportunitiesConsidered).toBeGreaterThanOrEqual(m.trades);
      // a different seed gives a different but still sane run
      const c = runSimulatedSession({
        chain: 'solana',
        seed: 7,
        ticks: 1_800,
        keepSnapshots: false,
      });
      expect(summarize(c)).not.toBe(summarize(a));
      expect(c.snapshots).toEqual([]);
    },
    TIMEOUT_MS,
  );

  it(
    'Solana: the band is a fill-failure statement, the gate is neutral and the execution-aware backtest matches paper',
    () => {
      // Filled Solana trades win almost always (600 ms rarely erases a 2–15 s dislocation), so the win rate
      // is (1 − failure rate) × filled-win. The test pins each factor instead of only their product, and a
      // second seed shows the band holds beyond the reference run (sim/venueProfiles.ts documents all six).
      for (const seed of [42, 7]) {
        const r = runSimulatedSession({ chain: 'solana', seed, ticks: TWO_HOURS });
        const o = outcomes(r);
        expect(r.state.metrics.winRate, `seed ${String(seed)} win`).toBeGreaterThanOrEqual(
          SOLANA_WIN_BAND[0],
        );
        expect(r.state.metrics.winRate, `seed ${String(seed)} win`).toBeLessThanOrEqual(
          SOLANA_WIN_BAND[1],
        );
        expect(o.filledWin, `seed ${String(seed)} filled-win`).toBeGreaterThanOrEqual(0.9);
        expect(o.failRate, `seed ${String(seed)} fail`).toBeGreaterThanOrEqual(SOLANA_FAIL_BAND[0]);
        expect(o.failRate, `seed ${String(seed)} fail`).toBeLessThanOrEqual(SOLANA_FAIL_BAND[1]);
        expect(r.state.metrics.winRate).toBeCloseTo((1 - o.failRate) * o.filledWin, 1);
        expectNonNegativeLedger(r.state);
        // the walk-forward model predicts the sign of the realised net far better than the base rate
        const basePositive =
          r.snapshots.filter((s) => (s.realizedNetBps ?? 0) > 0).length / r.snapshots.length;
        expect(r.signal.oosHitRate).toBeGreaterThan(Math.max(basePositive, 1 - basePositive) + 0.1);
        // ... yet on Solana the gate barely moves PnL per considered opportunity: dislocations survive 600 ms
        const ungated = runSimulatedSession({
          chain: 'solana',
          seed,
          ticks: TWO_HOURS,
          lrThresholdBps: -1e9,
          keepSnapshots: false,
        });
        expect(Math.abs(outcomes(ungated).perConsidered - o.perConsidered)).toBeLessThan(0.1);
        expect(Math.abs(ungated.state.metrics.winRate - r.state.metrics.winRate)).toBeLessThan(0.1);
        // the execution-aware backtest on the same snapshots and gate reproduces the paper win rate; the
        // raw re-priced score (no fill failure, no revert) is the toy upper bound the spec forbids
        const real = backtest(r.snapshots, sessionGate, {
          notionalUsd: 1_000,
          execution: { chain: DEFAULT_PAPER_CHAIN_CONFIG.solana },
        });
        const raw = backtest(r.snapshots, sessionGate, { notionalUsd: 1_000 });
        expect(real.n).toBeGreaterThanOrEqual(r.state.metrics.trades); // the engine also enforces in-flight and funding limits
        expect(Math.abs(real.hitRate - r.state.metrics.winRate)).toBeLessThan(0.1);
        expect(raw.hitRate).toBeGreaterThan(0.9);
        expect(real.totalNetUsd).toBeLessThan(raw.totalNetUsd * 0.7);
        expect(real.totalNetUsd).toBeGreaterThan(0);
      }
    },
    TIMEOUT_MS * 2,
  );

  it(
    'Ethereum at one-block latency: a non-integrated searcher trades but mostly fails or loses',
    () => {
      const a = runSimulatedSession({
        chain: 'ethereum',
        seed: 42,
        ticks: TWO_HOURS,
        keepSnapshots: false,
      });
      const b = runSimulatedSession({
        chain: 'ethereum',
        seed: 42,
        ticks: TWO_HOURS,
        keepSnapshots: false,
      });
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
      expectNonNegativeLedger(a.state);
      // one block of re-pricing is where adverse selection lives: filled trades lose more often than not,
      // and the regression gate is what limits the damage (fewer trades, far less loss per considered opp)
      const o = outcomes(a);
      expect(o.filledWin).toBeLessThan(0.6);
      const ungated = runSimulatedSession({
        chain: 'ethereum',
        seed: 42,
        ticks: TWO_HOURS,
        lrThresholdBps: -1e9,
        keepSnapshots: false,
      });
      expect(ungated.state.metrics.trades).toBeGreaterThan(a.state.metrics.trades * 2);
      expect(outcomes(ungated).perConsidered).toBeLessThan(o.perConsidered * 2); // both negative: ungated loses ≥ 2× more
      expect(o.perConsidered).toBeLessThan(0);
      // the execution-aware backtest agrees that an Ethereum rule would lose money (avgNetBps < 0 → never activated),
      // while the raw score would have activated it
      const withSnapshots = runSimulatedSession({ chain: 'ethereum', seed: 42, ticks: TWO_HOURS });
      const real = backtest(withSnapshots.snapshots, sessionGate, {
        notionalUsd: 1_000,
        execution: { chain: DEFAULT_PAPER_CHAIN_CONFIG.ethereum },
      });
      const raw = backtest(withSnapshots.snapshots, sessionGate, { notionalUsd: 1_000 });
      expect(real.avgNetBps).toBeLessThan(0);
      expect(real.hitRate).toBeLessThan(0.3);
      expect(Math.abs(real.hitRate - m.winRate)).toBeLessThan(0.1);
      expect(raw.avgNetBps).toBeGreaterThan(real.avgNetBps + 5);
    },
    TIMEOUT_MS * 2,
  );

  it(
    'long run (Solana, 8 simulated hours, seed 7): balance rejections do not accumulate and no venue drains',
    () => {
      // Inventory fills were charged the rebalance cost but never rebalanced: with a structurally
      // one-sided flow (buy on a CEX, sell on a DEX) venues drained until 45 % of the gate-passing
      // opportunities were rejected for balance and binance was left with ≈ 57 USDC of its 5 000.
      const r = runSimulatedSession({
        chain: 'solana',
        seed: 7,
        ticks: 8 * 3_600,
        keepSnapshots: false,
      });
      const c = r.considerResults;
      expect(Object.values(c).reduce((a, b) => a + b, 0)).toBe(r.opportunitiesConsidered);
      const passedGate = c.scheduled + c['rejected:balance'] + c['rejected:in-flight'];
      expect(c.scheduled).toBeGreaterThan(500);
      expect(c['rejected:balance'] / passedGate).toBeLessThan(0.02);
      expect(r.state.metrics.trades).toBe(c.scheduled - r.state.inFlight);
      // balances only move by realised PnL: every venue still funds several notionals and holds its base
      const seedBase = Object.values(r.state.balances).reduce((a, b) => a + b.base, 0n) / 7n;
      for (const [venue, b] of Object.entries(r.state.balances)) {
        expect(Number(b.quote) / 1e6, `${venue} quote`).toBeGreaterThan(4_000);
        expect(b.base, `${venue} base`).toBe(seedBase);
      }
      expectNonNegativeLedger(r.state);
      // equity = start + realised PnL + mark-to-market of the unchanged base inventory
      const baseUnits = Number(seedBase) / 1e9;
      const startMid = 5_000 / baseUnits;
      const markToMarket = 7 * baseUnits * ((r.state.markMidUsd ?? 0) - startMid);
      expect(r.state.inventoryPnlUsd).toBeCloseTo(markToMarket, 2);
      expect(r.state.pnlUsd).toBeCloseTo(r.state.realizedPnlUsd + markToMarket, 2);
    },
    TIMEOUT_MS,
  );

  it('skips training samples whose re-pricing would use a quote older than the freshness bound', () => {
    // binance never updates after the first tick. Its pairs are tradeable while that quote is ≤ 5 s old
    // (ticks 0–5); a candidate from tick 5 would be re-priced at tick 6 against the 6 s old quote. Such a
    // sample used to be recorded with the frozen price as its realised outcome (the regression target).
    const r = runSimulatedSession({
      chain: 'solana',
      seed: 42,
      ticks: 120,
      trainMinNetBps: -1e9,
      maxTrainPerTick: 100,
      profile: { venues: { binance: { staleProbPerTick: 1, staleTicksMax: 0 } } },
    });
    const withBinance = r.snapshots.filter(
      (s) => s.buyVenue === 'binance' || s.sellVenue === 'binance',
    );
    expect(withBinance.length).toBeGreaterThan(0);
    const lastUsable = DEFAULT_SESSION_START_TS + 4_000; // re-priced at +5 s: exactly the bound
    expect(Math.max(...withBinance.map((s) => s.ts))).toBe(lastUsable);
    // the other pairs keep producing samples for the whole run
    const others = r.snapshots.filter((s) => s.buyVenue !== 'binance' && s.sellVenue !== 'binance');
    expect(Math.max(...others.map((s) => s.ts))).toBeGreaterThan(
      DEFAULT_SESSION_START_TS + 100_000,
    );
    expect(r.trades.every((t) => t.buyVenue !== 'binance' && t.sellVenue !== 'binance')).toBe(true);
  });

  it(
    'walk-forward across 00:00 UTC: predictions stay within the range of the targets',
    () => {
      // The default start is 22:13:20 UTC, so a 2 h session crosses midnight at tick 6 400. With
      // hour_utc as a linear input the standardised hour jumped hundreds of sigma there: predictions
      // reached 1 021 bps (targets never exceed ≈ 135 bps) and the session's OOS R² was −1.30.
      const midnight = Date.UTC(2023, 10, 15);
      expect(DEFAULT_SESSION_START_TS).toBeLessThan(midnight);
      expect(DEFAULT_SESSION_START_TS + (TWO_HOURS - 1) * 1_000).toBeGreaterThan(midnight);
      const r = runSimulatedSession({ chain: 'ethereum', seed: 123, ticks: TWO_HOURS });
      const absMean = (from: number, to: number): number => {
        const xs = r.snapshots
          .filter((s) => s.ts >= from && s.ts < to)
          .map((s) => Math.abs(s.features.lr_pred_bps));
        expect(xs.length).toBeGreaterThan(20);
        return xs.reduce((a, b) => a + b, 0) / xs.length;
      };
      const maxTarget = Math.max(...r.snapshots.map((s) => Math.abs(s.realizedNetBps ?? 0)));
      const maxPred = Math.max(...r.snapshots.map((s) => Math.abs(s.features.lr_pred_bps)));
      expect(maxTarget).toBeGreaterThan(50);
      expect(maxPred).toBeLessThanOrEqual(maxTarget * 1.25);
      const before = absMean(midnight - 180_000, midnight);
      const after = absMean(midnight, midnight + 180_000);
      expect(after).toBeLessThan(before * 2);
      expect(r.signal.r2).toBeGreaterThan(0);
      expect(r.coefficients?.hour_utc).toBe(0);
      for (const t of r.trades)
        expect(Math.abs(t.gate.lrPredBps ?? 0)).toBeLessThanOrEqual(maxTarget * 1.25);
    },
    TIMEOUT_MS,
  );

  it(
    'runs at coarse ticks (5 s, 12 s, 60 s) without throwing, with a finite state and bounded opportunities',
    () => {
      // Used to throw `MoneyError: invalid bid/ask` once the simulator's Euler step went unstable.
      for (const chain of ['solana', 'ethereum'] as const) {
        for (const tickMs of [5_000, 12_000, 60_000]) {
          const r = runSimulatedSession({ chain, seed: 42, ticks: 600, tickMs });
          expect(r.lastTs).toBe(DEFAULT_SESSION_START_TS + 599 * tickMs);
          expect(Number.isFinite(r.state.equityUsd)).toBe(true);
          expect(Number.isFinite(r.state.metrics.totalNetUsd)).toBe(true);
          expect(r.state.markMidUsd).toBeGreaterThan(0);
          expectNonNegativeLedger(r.state);
          // no phantom dislocation: nothing the simulator can produce nets more than ~2 tail events
          for (const s of r.snapshots) expect(Math.abs(s.netBps)).toBeLessThan(200);
          for (const t of r.trades) expect(Math.abs(t.expectedNetUsd)).toBeLessThan(20);
        }
      }
    },
    TIMEOUT_MS,
  );

  it(
    'runs the rule-gated modes with an active pattern',
    () => {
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
      const or = runSimulatedSession({
        chain: 'solana',
        seed: 42,
        ticks: 1_800,
        mode: 'lr-or-rules',
        activeRules: [rule],
        keepSnapshots: false,
      });
      expect(or.trades.length).toBeGreaterThan(0);
      expect(or.trades.some((t) => t.gate.patternIds.includes('rule_wide'))).toBe(true);
      const and = runSimulatedSession({
        chain: 'solana',
        seed: 42,
        ticks: 1_800,
        mode: 'lr-and-rules',
        activeRules: [rule],
        keepSnapshots: false,
      });
      expect(and.trades.length).toBeGreaterThan(0);
      expect(
        and.trades.every(
          (t) =>
            t.gate.patternIds.includes('rule_wide') &&
            t.gate.lrPredBps !== null &&
            t.gate.lrPredBps > DEFAULT_LR_THRESHOLD_BPS,
        ),
      ).toBe(true);
      const strict = runSimulatedSession({
        chain: 'solana',
        seed: 42,
        ticks: 600,
        mode: 'lr-and-rules',
        activeRules: [],
        keepSnapshots: false,
      });
      expect(strict.trades).toEqual([]);
    },
    TIMEOUT_MS,
  );
});
