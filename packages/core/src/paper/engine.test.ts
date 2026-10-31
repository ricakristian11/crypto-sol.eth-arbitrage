import { describe, expect, it } from 'vitest';
import { opportunity, quote, snapshot } from '../__fixtures__/market.js';
import { PaperError } from '../errors.js';
import { History } from '../history.js';
import { usdToUnits } from '../money.js';
import { createRng } from '../rng.js';
import type { GateDecision, Opportunity, VenueQuote } from '../types.js';
import { parsePaperConfig, type PaperConfigInput } from './config.js';
import { PaperEngine } from './engine.js';

const T0 = 1_000_000;
const PASS: GateDecision = { pass: true, mode: 'lr', lrPredBps: 4, matchedRuleIds: ['rule_x'], reasons: [] };
const FAIL: GateDecision = { ...PASS, pass: false };
const USDC = 1_000_000n;
const SOL = 1_000_000_000n;

function engine(overrides: PaperConfigInput = {}, seed = 1): PaperEngine {
  const config = parsePaperConfig({
    chains: { solana: { latencyMs: 1_000, fillFailureProb: 0 }, ethereum: { latencyMs: 12_000, fillFailureProb: 0 } },
    ...overrides,
  });
  return new PaperEngine(config, createRng(seed), 'solana');
}

/** raydium at 100 (no LP fee, $0.01 network fee) and orca / binance at `sellMid`. */
function quotes(sellMid: number, ts: number): VenueQuote[] {
  return [
    quote('raydium', 100, { feeBps: 0, networkFeeUsd: 0.01, ts }),
    quote('orca', sellMid, { feeBps: 0, networkFeeUsd: 0.01, ts }),
    quote('binance', sellMid, { feeBps: 0, ts }),
    quote('meteora', 100, { feeBps: 0, networkFeeUsd: 0.01, ts }),
  ];
}

function setup(sellMid = 101): { e: PaperEngine; h: History; opp: Opportunity; inv: Opportunity } {
  const e = engine();
  const h = new History('solana', 100);
  h.push(snapshot(T0, quotes(sellMid, T0)));
  e.observeMid(100, T0);
  const q = h.quotesAt(T0)!;
  const opp = opportunity(q.find((x) => x.venue === 'raydium')!, q.find((x) => x.venue === 'orca')!);
  const inv = opportunity(q.find((x) => x.venue === 'raydium')!, q.find((x) => x.venue === 'binance')!);
  return { e, h, opp, inv };
}

describe('PaperEngine balances and accounting', () => {
  it('seeds exact bigint balances per venue at the first observed mid', () => {
    const e = engine();
    expect(e.isSeeded()).toBe(false);
    expect(e.equityUsd()).toBe(0);
    e.observeMid(100, T0);
    expect(e.isSeeded()).toBe(true);
    const s = e.state();
    expect(Object.keys(s.balances)).toHaveLength(7);
    for (const b of Object.values(s.balances)) expect(b).toEqual({ base: 50n * SOL, quote: 5_000n * USDC });
    expect(s.startingEquityUsd).toBe(70_000);
    expect(s.equityUsd).toBe(70_000);
    expect(s.pnlUsd).toBe(0);
    expect(s.markMidUsd).toBe(100);
    expect(s.equityCurve).toHaveLength(1);
    expect(s.ts).toBe(T0);
    e.observeMid(110, T0 + 1);
    expect(e.state().inventoryPnlUsd).toBeCloseTo(7 * 50 * 10, 9);
    expect(e.state().realizedPnlUsd).toBe(0);
    expect(() => e.observeMid(0, T0)).toThrow(PaperError);
  });

  it('atomic fill: quote leaves the buy venue and comes back plus net on the sell venue, fees deducted once', () => {
    const { e, h, opp } = setup();
    expect(opp.executionClass).toBe('atomic');
    expect(opp.netUsd).toBeCloseTo(9.98, 9); // $1 000 × 1 % − 2 × $0.01
    expect(e.consider(opp, PASS, T0)).toBe('scheduled');
    expect(e.pendingCount).toBe(1);
    expect(e.state().inFlight).toBe(1);
    expect(e.settle(T0 + 999, h)).toEqual([]); // latency not elapsed
    expect(e.settle(T0 + 1_000, h)).toEqual([]); // history has not reached the re-pricing time
    h.push(snapshot(T0 + 1_000, quotes(101, T0 + 1_000)));
    const [trade] = e.settle(T0 + 1_000, h);
    expect(trade).toMatchObject({
      id: 'solana-000001',
      chain: 'solana',
      buyVenue: 'raydium',
      sellVenue: 'orca',
      pairKey: 'raydium->orca',
      executionClass: 'atomic',
      notionalUsd: 1_000,
      status: 'filled',
      latencyMs: 1_000,
      gate: { lrPredBps: 4, patternIds: ['rule_x'] },
      ts: T0,
      settledTs: T0 + 1_000,
    });
    expect(trade!.expectedNetUsd).toBeCloseTo(9.98, 9);
    expect(trade!.realizedNetUsd).toBeCloseTo(9.98, 9);
    expect(trade!.baseAmount).toBe(10n * SOL);
    const b = e.state().balances;
    expect(b.raydium).toEqual({ base: 50n * SOL, quote: 4_000n * USDC });
    expect(b.orca).toEqual({ base: 50n * SOL, quote: 5_000n * USDC + 1_009_980_000n });
    expect(b.binance).toEqual({ base: 50n * SOL, quote: 5_000n * USDC });
    expect(e.pendingCount).toBe(0);
    const m = e.metrics();
    expect(m).toMatchObject({ trades: 1, wins: 1, losses: 0, winRate: 1, maxDrawdownUsd: 0 });
    expect(m.totalNetUsd).toBeCloseTo(9.98, 9);
    expect(m.avgNetBps).toBeCloseTo(99.8, 9);
    expect(m.byPair['raydium->orca']).toMatchObject({ n: 1, hitRate: 1 });
    expect(e.state().realizedPnlUsd).toBeCloseTo(9.98, 9);
    // settlement marks inventory to the mid of the two legs: 350 SOL × (100.5 − 100)
    expect(e.state().inventoryPnlUsd).toBeCloseTo(175, 6);
    expect(e.state().equityUsd).toBeCloseTo(70_009.98 + 175, 6);
    e.observeMid(100, T0 + 1_000);
    expect(e.state().equityUsd).toBeCloseTo(70_009.98, 6);
    expect(e.state().pnlUsd).toBeCloseTo(9.98, 6);
  });

  it('atomic revert loses only the network fees', () => {
    const { e, h, opp } = setup();
    e.consider(opp, PASS, T0);
    h.push(snapshot(T0 + 1_000, quotes(100, T0 + 1_000))); // spread gone: re-priced net = −$0.02 ≤ 0
    const [trade] = e.settle(T0 + 1_000, h);
    expect(trade!.status).toBe('reverted');
    expect(trade!.realizedNetUsd).toBeCloseTo(-0.02, 12);
    const b = e.state().balances;
    expect(b.raydium).toEqual({ base: 50n * SOL, quote: 5_000n * USDC - 20_000n });
    expect(b.orca).toEqual({ base: 50n * SOL, quote: 5_000n * USDC });
    expect(e.metrics()).toMatchObject({ trades: 1, wins: 0, losses: 1, winRate: 0 });
    expect(e.metrics().maxDrawdownUsd).toBeCloseTo(0.02, 12);
  });

  it('inventory fills at the re-priced levels, win or lose, moving base against quote', () => {
    const { e, h, inv } = setup();
    expect(inv.executionClass).toBe('inventory');
    expect(e.consider(inv, PASS, T0)).toBe('scheduled');
    h.push(snapshot(T0 + 1_000, quotes(99.5, T0 + 1_000))); // the spread inverted during the latency
    const [trade] = e.settle(T0 + 1_000, h);
    expect(trade!.status).toBe('filled');
    const expected = 1_000 * (99.5 / 100 - 1) - 0.01 - 0.2; // adverse move − DEX network fee − 2 bps rebalance
    expect(trade!.realizedNetUsd).toBeCloseTo(expected, 9);
    expect(trade!.realizedNetUsd).toBeLessThan(0);
    const base = usdToUnits(1_000, 9, 100);
    expect(trade!.baseAmount).toBe(base);
    const b = e.state().balances;
    expect(b.raydium).toEqual({ base: 50n * SOL + base, quote: 4_000n * USDC });
    expect(b.binance!.base).toBe(50n * SOL - base);
    expect(b.binance!.quote).toBe(5_000n * USDC + 994_790_000n); // 1 000 − 5.21 USDC
    // total quote change equals the realised net (fees deducted exactly once)
    const totalQuote = Object.values(b).reduce((a, v) => a + v.quote, 0n);
    expect(totalQuote - 7n * 5_000n * USDC).toBe(-5_210_000n);
    const totalBase = Object.values(b).reduce((a, v) => a + v.base, 0n);
    expect(totalBase).toBe(7n * 50n * SOL);
    expect(e.metrics().byPair['raydium->binance']).toMatchObject({ n: 1, hitRate: 0 });
  });

  it('fill failure pays the network fees only and the probability grows with the expected net', () => {
    const e = engine({ chains: { solana: { latencyMs: 1_000, fillFailureProb: 1 }, ethereum: { latencyMs: 1, fillFailureProb: 0 } } });
    const h = new History('solana', 10);
    h.push(snapshot(T0, quotes(101, T0)));
    e.observeMid(100, T0);
    const q = h.quotesAt(T0)!;
    const opp = opportunity(q[0]!, q[1]!);
    e.consider(opp, PASS, T0);
    h.push(snapshot(T0 + 1_000, quotes(101, T0 + 1_000)));
    const [trade] = e.settle(T0 + 1_000, h);
    expect(trade!.status).toBe('failed');
    expect(trade!.realizedNetUsd).toBeCloseTo(-0.02, 12);
    expect(e.state().balances.raydium!.quote).toBe(5_000n * USDC - 20_000n);
    const sloped = engine({ chains: { solana: { latencyMs: 1, fillFailureProb: 0.2, fillFailureSlopePerBps: 0.01, maxFillFailureProb: 0.5 }, ethereum: { latencyMs: 1, fillFailureProb: 0 } } });
    expect(sloped.fillFailureProb).toBe(0.2);
    expect(sloped.fillFailureProbFor(10)).toBeCloseTo(0.3, 12);
    expect(sloped.fillFailureProbFor(1_000)).toBe(0.5);
    expect(sloped.latencyMs).toBe(1);
  });

  it('marks the execution failed when a leg has no quote once history reaches the settle time', () => {
    const { e, h, opp } = setup();
    e.consider(opp, PASS, T0);
    h.push(snapshot(T0 + 1_000, [quote('raydium', 100, { feeBps: 0, networkFeeUsd: 0.01 })]));
    const [trade] = e.settle(T0 + 1_000, h);
    expect(trade!.status).toBe('failed');
    expect(trade!.realizedNetUsd).toBeCloseTo(-0.02, 12);
  });
});

describe('PaperEngine scheduling', () => {
  it('rejects for chain, auto-trade, min net, gate, in-flight and balance, in that order', () => {
    const { e, h, opp, inv } = setup();
    const ethOpp = { ...opp, chain: 'ethereum' as const };
    expect(e.consider(ethOpp, PASS, T0)).toBe('rejected:chain');
    e.updateSettings({ autoTrade: false });
    expect(e.consider(opp, PASS, T0)).toBe('rejected:auto-trade-off');
    e.updateSettings({ autoTrade: true, minNetBps: 200 });
    expect(e.consider(opp, PASS, T0)).toBe('rejected:min-net');
    e.updateSettings({ minNetBps: 5 });
    expect(e.consider(opp, FAIL, T0)).toBe('rejected:gate');
    expect(e.consider(opp, PASS, T0)).toBe('scheduled');
    expect(e.consider(opp, PASS, T0)).toBe('rejected:in-flight');
    expect(e.consider(inv, PASS, T0)).toBe('scheduled'); // a different pair may be in flight at the same time
    const big = opportunity(h.quoteAt(T0, 'meteora')!, h.quoteAt(T0, 'orca')!, { notionalUsd: 6_000 });
    expect(e.consider(big, PASS, T0)).toBe('rejected:balance');
    const smallInv = opportunity(h.quoteAt(T0, 'meteora')!, h.quoteAt(T0, 'binance')!, { notionalUsd: 100 });
    expect(smallInv.executionClass).toBe('inventory');
    const sellBaseShort = { ...smallInv, baseAmount: 51n * SOL }; // binance holds 50 SOL
    expect(e.consider(sellBaseShort, PASS, T0)).toBe('rejected:balance');
    expect(e.pendingCount).toBe(2);
    h.push(snapshot(T0 + 1_000, quotes(101, T0 + 1_000)));
    const settled = e.settle(T0 + 1_000, h);
    expect(settled.map((t) => t.id)).toEqual(['solana-000001', 'solana-000002']);
    expect(e.consider(opp, PASS, T0 + 1_000)).toBe('scheduled'); // the pair is free again
    expect(e.trades()[2]?.id).toBeUndefined();
    expect(e.settings()).toEqual({ notionalUsd: 1_000, minNetBps: 5, autoTrade: true });
    expect(() => e.updateSettings({ notionalUsd: 0 })).toThrow(PaperError);
    expect(() => e.updateSettings({ minNetBps: Number.NaN })).toThrow(PaperError);
  });

  it('seeds itself from the first considered opportunity when no mid was observed', () => {
    const e = engine();
    const { opp } = setup();
    expect(e.consider(opp, FAIL, T0)).toBe('rejected:gate');
    expect(e.isSeeded()).toBe(true);
    expect(e.state().markMidUsd).toBeCloseTo(100, 6);
  });

  it('is deterministic for the same seed and call sequence, and ids restart after reset', () => {
    const run = (seed: number): PaperEngine => {
      const e = engine({ seedQuoteUsd: 100_000, chains: { solana: { latencyMs: 1_000, fillFailureProb: 0.5 }, ethereum: { latencyMs: 1, fillFailureProb: 0 } } }, seed);
      const h = new History('solana', 100);
      let ts = T0;
      for (let i = 0; i < 30; i += 1) {
        h.push(snapshot(ts, quotes(100 + (i % 3), ts)));
        e.observeMid(100, ts);
        e.settle(ts, h);
        const q = h.quotesAt(ts)!;
        e.consider(opportunity(q[0]!, q[1]!), PASS, ts);
        e.consider(opportunity(q[0]!, q[2]!), PASS, ts);
        ts += 1_000;
      }
      return e;
    };
    const a = run(7);
    const b = run(7);
    const c = run(8);
    expect(a.trades().length).toBeGreaterThan(10);
    expect(a.trades()).toEqual(b.trades());
    expect(a.state()).toEqual(b.state());
    expect(a.trades().map((t) => t.status)).not.toEqual(c.trades().map((t) => t.status));
    expect(a.trades().map((t) => t.id)).toEqual(a.trades().map((_, i) => `solana-${String(i + 1).padStart(6, '0')}`));
    expect(new Set(a.trades().map((t) => t.status)).size).toBeGreaterThan(1);
    expect(a.trades(3)).toEqual(a.trades().slice(-3));
    expect(a.trades(0)).toEqual([]);
    const settings = a.settings();
    a.reset();
    expect(a.isSeeded()).toBe(false);
    expect(a.trades()).toEqual([]);
    expect(a.pendingCount).toBe(0);
    expect(a.state().equityCurve).toEqual([]);
    expect(a.metrics()).toMatchObject({ trades: 0, winRate: 0, totalNetUsd: 0, maxDrawdownUsd: 0, byPair: {} });
    expect(a.settings()).toEqual(settings);
    for (const bal of Object.values(a.state().balances)) expect(bal).toEqual({ base: 0n, quote: 0n });
    a.observeMid(100, T0);
    const h = new History('solana', 10);
    h.push(snapshot(T0, quotes(101, T0)));
    const q = h.quotesAt(T0)!;
    a.consider(opportunity(q[0]!, q[1]!), PASS, T0);
    h.push(snapshot(T0 + 1_000, quotes(101, T0 + 1_000)));
    expect(a.settle(T0 + 1_000, h)[0]?.id).toBe('solana-000001');
  });

  it('tracks the equity curve, realised drawdown and last trades', () => {
    const e = engine({ maxEquityCurvePoints: 4, maxLastTrades: 2 });
    const h = new History('solana', 100);
    e.observeMid(100, T0);
    const play = (i: number, sellMid: number, outcomeMid: number): void => {
      const ts = T0 + i * 2_000;
      h.push(snapshot(ts, quotes(sellMid, ts)));
      const q = h.quotesAt(ts)!;
      expect(e.consider(opportunity(q[0]!, q[1]!), PASS, ts)).toBe('scheduled');
      h.push(snapshot(ts + 1_000, quotes(outcomeMid, ts + 1_000)));
      expect(e.settle(ts + 1_000, h)).toHaveLength(1);
    };
    play(0, 101, 101); // +9.98
    play(1, 101, 100.5); // +4.98
    play(2, 101, 100); // revert −0.02
    play(3, 101, 100); // revert −0.02
    play(4, 101, 101); // +9.98
    const m = e.metrics();
    expect(m.trades).toBe(5);
    expect(m.wins).toBe(3);
    expect(m.totalNetUsd).toBeCloseTo(24.9, 9);
    expect(m.maxDrawdownUsd).toBeCloseTo(0.04, 9);
    const s = e.state();
    expect(s.equityCurve).toHaveLength(4); // capped
    expect(s.lastTrades.map((t) => t.id)).toEqual(['solana-000004', 'solana-000005']);
    expect(s.equityCurve.at(-1)!.realizedPnlUsd).toBeCloseTo(24.9, 9);
    expect(s.equityCurve.at(-1)!.equityUsd).toBeCloseTo(70_024.9 + 175, 6); // + inventory marked at 100.5
    e.snapshotEquity(T0 + 99_999);
    expect(e.state().equityCurve.at(-1)!.ts).toBe(T0 + 99_999);
    expect(e.state().ts).toBe(T0 + 9_000);
    const fresh = engine();
    fresh.snapshotEquity(T0);
    expect(fresh.state().equityCurve).toEqual([]); // not seeded yet
  });
});
