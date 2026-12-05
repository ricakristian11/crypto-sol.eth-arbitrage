import { describe, expect, it } from 'vitest';
import { opportunity, quote, snapshot } from '../__fixtures__/market.js';
import { PaperError } from '../errors.js';
import { History } from '../history.js';
import { usdToUnits } from '../money.js';
import { createRng } from '../rng.js';
import type {
  GateDecision,
  Opportunity,
  PairStats,
  PaperState,
  PaperTrade,
  VenueQuote,
} from '../types.js';
import { parsePaperConfig, type PaperConfigInput } from './config.js';
import { PaperEngine, type ConsiderResult } from './engine.js';

const T0 = 1_000_000;
const PASS: GateDecision = {
  pass: true,
  mode: 'lr',
  lrPredBps: 4,
  matchedRuleIds: ['rule_x'],
  reasons: [],
};
const FAIL: GateDecision = { ...PASS, pass: false };
const USDC = 1_000_000n;
const SOL = 1_000_000_000n;

function engine(overrides: PaperConfigInput = {}, seed = 1): PaperEngine {
  const config = parsePaperConfig({
    chains: {
      solana: { latencyMs: 1_000, fillFailureProb: 0 },
      ethereum: { latencyMs: 12_000, fillFailureProb: 0 },
    },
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
  const opp = opportunity(
    q.find((x) => x.venue === 'raydium')!,
    q.find((x) => x.venue === 'orca')!,
  );
  const inv = opportunity(
    q.find((x) => x.venue === 'raydium')!,
    q.find((x) => x.venue === 'binance')!,
  );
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
    for (const b of Object.values(s.balances))
      expect(b).toEqual({ base: 50n * SOL, quote: 5_000n * USDC });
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

  it('atomic fill: quote leaves the buy venue and returns there plus net (one wallet, one transaction), fees deducted once', () => {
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
    expect(b.raydium).toEqual({ base: 50n * SOL, quote: 5_000n * USDC + 9_980_000n });
    expect(b.orca).toEqual({ base: 50n * SOL, quote: 5_000n * USDC }); // nothing parks on the sell venue
    expect(b.binance).toEqual({ base: 50n * SOL, quote: 5_000n * USDC });
    expect(e.pendingCount).toBe(0);
    const m = e.metrics();
    expect(m).toMatchObject({ trades: 1, wins: 1, losses: 0, winRate: 1, maxDrawdownUsd: 0 });
    expect(m.totalNetUsd).toBeCloseTo(9.98, 9);
    expect(m.avgNetBps).toBeCloseTo(99.8, 9);
    expect(m.byPair['raydium->orca']).toMatchObject({ n: 1, hitRate: 1 });
    expect(e.state().realizedPnlUsd).toBeCloseTo(9.98, 9);
    // settlement does not touch the mark: the traded pair's own mids (100 / 101) would bias equity
    expect(e.state().markMidUsd).toBe(100);
    expect(e.state().inventoryPnlUsd).toBeCloseTo(0, 6);
    expect(e.state().equityUsd).toBeCloseTo(70_009.98, 6);
    expect(e.state().equityCurve.at(-1)!.equityUsd).toBeCloseTo(70_009.98, 6);
    e.observeMid(100.5, T0 + 1_000);
    expect(e.state().inventoryPnlUsd).toBeCloseTo(175, 6); // 350 SOL × 0.5, from the reference mid only
    expect(e.state().pnlUsd).toBeCloseTo(9.98 + 175, 6);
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

  it('inventory fills at the re-priced levels, win or lose, and is rebalanced: only the net lands on the sell venue', () => {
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
    // The 2 bps rebalance charge pays for moving the bought base to the sell venue and the notional
    // back, so both venues keep their pre-trade split and the sell venue books the realised net.
    const b = e.state().balances;
    expect(b.raydium).toEqual({ base: 50n * SOL, quote: 5_000n * USDC });
    expect(b.binance).toEqual({ base: 50n * SOL, quote: 5_000n * USDC - 5_210_000n }); // −5.21 USDC
    // total quote change equals the realised net (fees deducted exactly once)
    const totalQuote = Object.values(b).reduce((a, v) => a + v.quote, 0n);
    expect(totalQuote - 7n * 5_000n * USDC).toBe(-5_210_000n);
    const totalBase = Object.values(b).reduce((a, v) => a + v.base, 0n);
    expect(totalBase).toBe(7n * 50n * SOL);
    expect(e.metrics().byPair['raydium->binance']).toMatchObject({ n: 1, hitRate: 0 });
  });

  it('a one-directional inventory flow never drains a venue: no rejected:balance, base and equity conserved', () => {
    // 200 consecutive binance → raydium fills at $1 000. Without the rebalance the buy venue ran out
    // of quote after 5 fills (5 000 USDC seed) and the sell venue out of base after 50 (50 SOL).
    const e = engine();
    const h = new History('solana', 1_000);
    e.observeMid(100, T0);
    const start = e.state();
    const sum = (
      balances: PaperState['balances'],
      field: 'base' | 'quote',
      skip: string[] = [],
    ): bigint =>
      Object.entries(balances).reduce((a, [v, b]) => (skip.includes(v) ? a : a + b[field]), 0n);
    const at = (t: number): [VenueQuote, VenueQuote] => [
      quote('binance', 100, { feeBps: 0, ts: t }),
      quote('raydium', 101, { feeBps: 0, networkFeeUsd: 0.01, ts: t }),
    ];
    const results: ConsiderResult[] = [];
    let netUnits = 0n;
    for (let i = 0; i < 200; i += 1) {
      const ts = T0 + i * 2_000;
      const [buy, sell] = at(ts);
      h.push({ chain: 'solana', ts, quotes: [buy, sell] });
      const opp = opportunity(buy, sell);
      expect(opp.executionClass).toBe('inventory');
      results.push(e.consider(opp, PASS, ts));
      h.push({ chain: 'solana', ts: ts + 1_000, quotes: at(ts + 1_000) });
      for (const t of e.settle(ts + 1_000, h)) {
        expect(t.status).toBe('filled');
        expect(t.realizedNetUsd).toBeCloseTo(10 - 0.01 - 0.2, 9); // 1 % − network fee − 2 bps rebalance
        netUnits += 9_790_000n;
      }
    }
    expect(results.filter((r) => r === 'rejected:balance')).toEqual([]);
    expect(results.every((r) => r === 'scheduled')).toBe(true);
    const end = e.state();
    expect(end.metrics.trades).toBe(200);
    expect(netUnits).toBe(200n * 9_790_000n);
    // the buy venue is back at its seed after every trade, the sell venue holds seed + realised net
    expect(end.balances.binance).toEqual(start.balances.binance);
    expect(end.balances.raydium).toEqual({ base: 50n * SOL, quote: 5_000n * USDC + netUnits });
    // conservation: no base is created or lost, total quote moves by the realised net only
    expect(sum(end.balances, 'base')).toBe(sum(start.balances, 'base'));
    expect(sum(end.balances, 'quote') - sum(start.balances, 'quote')).toBe(netUnits);
    expect(sum(end.balances, 'quote', ['raydium'])).toBe(sum(start.balances, 'quote', ['raydium']));
    // equity at the unchanged mark = starting equity + realised PnL (nothing leaks into inventory PnL)
    expect(end.equityUsd).toBeCloseTo(start.equityUsd + 200 * 9.79, 6);
    expect(end.realizedPnlUsd).toBeCloseTo(200 * 9.79, 6);
    expect(end.inventoryPnlUsd).toBeCloseTo(0, 6);
  });

  it('a rebalanced inventory loss the sell venue cannot cover comes out of the returned notional', () => {
    // 2 USDC of quote per venue and a $2 notional. kraken sells base for an inventory trade whose
    // sell price collapses during the latency (loss ≈ $1.98): the first loss fits into kraken's own
    // quote, the second does not, so the buy venue gets its notional back minus the shortfall. Both
    // losses are booked in full and no ledger goes negative.
    const e = new PaperEngine(
      parsePaperConfig({
        seedQuoteUsd: 2,
        seedBaseUsd: 5_000,
        chains: { solana: { latencyMs: 1_000, fillFailureProb: 0 } },
      }),
      createRng(1),
      'solana',
    );
    const h = new History('solana', 10);
    e.observeMid(100, T0);
    const play = (ts: number): PaperTrade | undefined => {
      const buy = quote('raydium', 100, { feeBps: 0, networkFeeUsd: 0, ts });
      const sell = quote('kraken', 101, { feeBps: 0, ts });
      h.push({ chain: 'solana', ts, quotes: [buy, sell] });
      expect(e.consider(opportunity(buy, sell, { notionalUsd: 2 }), PASS, ts)).toBe('scheduled');
      h.push({
        chain: 'solana',
        ts: ts + 1_000,
        quotes: [
          quote('raydium', 100, { feeBps: 0, networkFeeUsd: 0, ts: ts + 1_000 }),
          quote('kraken', 1, { feeBps: 0, ts: ts + 1_000 }),
        ],
      });
      return e.settle(ts + 1_000, h)[0];
    };
    const first = play(T0);
    expect(first?.status).toBe('filled');
    expect(first?.realizedNetUsd).toBeCloseTo(-1.9804, 9); // 0.02 SOL sold at 1 − $2 − 2 bps rebalance
    let b = e.state().balances;
    expect(b.kraken?.quote).toBe(19_600n); // 2 − 1.9804 USDC: kraken covers it
    expect(b.raydium?.quote).toBe(2n * USDC);

    const second = play(T0 + 2_000);
    expect(second?.status).toBe('filled');
    b = e.state().balances;
    expect(b.kraken?.quote).toBe(0n);
    expect(b.raydium?.quote).toBe(2n * USDC - (1_980_400n - 19_600n));
    for (const v of Object.values(b)) {
      expect(v.quote >= 0n).toBe(true);
      expect(v.base >= 0n).toBe(true);
    }
    const totalQuote = Object.values(b).reduce((a, v) => a + v.quote, 0n);
    expect(totalQuote).toBe(7n * 2n * USDC - 2n * 1_980_400n);
    expect(e.state().realizedPnlUsd).toBeCloseTo(-2 * 1.9804, 9);
  });

  it('fill failure pays the network fees only and the probability grows with the expected net', () => {
    const e = engine({
      chains: {
        solana: { latencyMs: 1_000, fillFailureProb: 1 },
        ethereum: { latencyMs: 1, fillFailureProb: 0 },
      },
    });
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
    const sloped = engine({
      chains: {
        solana: {
          latencyMs: 1,
          fillFailureProb: 0.2,
          fillFailureSlopePerBps: 0.01,
          maxFillFailureProb: 0.5,
        },
        ethereum: { latencyMs: 1, fillFailureProb: 0 },
      },
    });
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
  it('fails (fees only) an execution whose leg is still the frozen quote, now older than the freshness bound', () => {
    // binance stalled at T0 while raydium moved: tradeable at T0 + 4.5 s (quote 4.5 s old), but at the
    // settle time the only binance quote is 5.5 s old. It used to be booked as a fill at the phantom price.
    const e = engine();
    const h = new History('solana', 100);
    const frozen = quote('binance', 100, { feeBps: 0, ts: T0 });
    const raydium = (mid: number, ts: number): VenueQuote =>
      quote('raydium', mid, { feeBps: 0, networkFeeUsd: 0.01, ts });
    h.push({ chain: 'solana', ts: T0, quotes: [frozen, raydium(100, T0)] });
    e.observeMid(100, T0);
    h.push({ chain: 'solana', ts: T0 + 4_500, quotes: [frozen, raydium(101, T0 + 4_500)] });
    const opp = opportunity(frozen, raydium(101, T0 + 4_500), { now: T0 + 4_500 });
    expect(opp.executionClass).toBe('inventory');
    expect(opp.quoteAgeMs).toBe(4_500);
    expect(opp.netUsd).toBeGreaterThan(5);
    const before = e.state();
    expect(e.consider(opp, PASS, T0 + 4_500)).toBe('scheduled');
    h.push({ chain: 'solana', ts: T0 + 5_500, quotes: [frozen, raydium(101, T0 + 5_500)] });
    const [trade] = e.settle(T0 + 5_500, h);
    expect(trade?.status).toBe('failed');
    expect(trade?.realizedNetUsd).toBeCloseTo(-0.01, 12); // the raydium leg's network fee only
    expect(e.pendingCount).toBe(0);
    const after = e.state();
    expect(after.balances.raydium).toEqual(before.balances.raydium);
    expect(after.balances.binance?.base).toBe(before.balances.binance?.base);
    expect(after.balances.binance?.quote).toBe((before.balances.binance?.quote ?? 0n) - 10_000n);
    expect(after.metrics.wins).toBe(0);

    // the same send with a binance quote that did update settles as an ordinary (losing) inventory fill
    const e2 = engine();
    e2.observeMid(100, T0);
    expect(e2.consider(opp, PASS, T0 + 4_500)).toBe('scheduled');
    const h2 = new History('solana', 100);
    h2.push({ chain: 'solana', ts: T0 + 4_500, quotes: [frozen, raydium(101, T0 + 4_500)] });
    h2.push({
      chain: 'solana',
      ts: T0 + 5_500,
      quotes: [quote('binance', 101, { feeBps: 0, ts: T0 + 5_500 }), raydium(101, T0 + 5_500)],
    });
    const [filled] = e2.settle(T0 + 5_500, h2);
    expect(filled?.status).toBe('filled');
    expect(filled?.realizedNetUsd).toBeLessThan(0);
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
    const big = opportunity(h.quoteAt(T0, 'meteora')!, h.quoteAt(T0, 'orca')!, {
      notionalUsd: 6_000,
    });
    expect(e.consider(big, PASS, T0)).toBe('rejected:balance');
    const smallInv = opportunity(h.quoteAt(T0, 'meteora')!, h.quoteAt(T0, 'binance')!, {
      notionalUsd: 100,
    });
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

  it('reserves funds for pending executions so a venue cannot be scheduled twice against the same balance', () => {
    const e = engine({ seedQuoteUsd: 1_000, seedBaseUsd: 1_000 });
    const h = new History('solana', 10);
    h.push(snapshot(T0, quotes(101, T0)));
    e.observeMid(100, T0);
    const ray = h.quoteAt(T0, 'raydium')!;
    const toOrca = opportunity(ray, h.quoteAt(T0, 'orca')!);
    const toMeteora = opportunity(ray, {
      ...h.quoteAt(T0, 'meteora')!,
      mid: 101,
      buyPrice: 101,
      sellPrice: 101,
    });
    const toBinance = opportunity(ray, h.quoteAt(T0, 'binance')!);
    expect(e.consider(toOrca, PASS, T0)).toBe('scheduled'); // commits raydium's whole $1 000
    expect(e.availableQuote('raydium')).toBe(0n);
    expect(e.consider(toMeteora, PASS, T0)).toBe('rejected:balance');
    expect(e.consider(toBinance, PASS, T0)).toBe('rejected:balance');
    // the inventory sell leg reserves base on the sell venue too: binance holds 10 SOL
    const sellBinance = opportunity(h.quoteAt(T0, 'meteora')!, h.quoteAt(T0, 'binance')!, {
      notionalUsd: 600,
    });
    expect(e.consider(sellBinance, PASS, T0)).toBe('scheduled');
    expect(e.availableBase('binance')).toBe(10n * SOL - sellBinance.baseAmount);
    const orcaAt100 = quote('orca', 100, { feeBps: 0, networkFeeUsd: 0.01, ts: T0 });
    const sellBinanceAgain = opportunity(orcaAt100, h.quoteAt(T0, 'binance')!, {
      notionalUsd: 600,
    });
    expect(e.consider(sellBinanceAgain, PASS, T0)).toBe('rejected:balance');
    h.push(snapshot(T0 + 1_000, quotes(101, T0 + 1_000)));
    const settled = e.settle(T0 + 1_000, h);
    expect(settled).toHaveLength(2);
    expect(settled.every((t) => t.status === 'filled')).toBe(true);
    // reservations are released at settlement and no balance ever went negative
    expect(e.availableQuote('raydium')).toBe(e.state().balances.raydium!.quote);
    expect(e.availableBase('binance')).toBe(e.state().balances.binance!.base);
    for (const b of Object.values(e.state().balances)) {
      expect(b.quote).toBeGreaterThanOrEqual(0n);
      expect(b.base).toBeGreaterThanOrEqual(0n);
    }
    expect(e.consider(toMeteora, PASS, T0 + 1_000)).toBe('scheduled'); // funds are free again
  });

  it('fails (fees only) an inventory execution whose re-priced base exceeds what the sell venue holds', () => {
    // 0.1 SOL per venue; the opportunity buys exactly that much at 100, but the buy price falls to 95
    // during the latency, so the re-priced leg needs 0.10526 SOL on binance.
    const e = engine({ seedQuoteUsd: 1_000, seedBaseUsd: 10 });
    const h = new History('solana', 10);
    const at = (rayMid: number, ts: number): VenueQuote[] => [
      quote('raydium', rayMid, { feeBps: 0, networkFeeUsd: 0.01, ts }),
      quote('binance', 101, { feeBps: 0, ts }),
    ];
    h.push(snapshot(T0, at(100, T0)));
    e.observeMid(100, T0);
    const inv = opportunity(h.quoteAt(T0, 'raydium')!, h.quoteAt(T0, 'binance')!, {
      notionalUsd: 10,
    });
    expect(inv.baseAmount).toBe(100_000_000n);
    expect(e.state().balances.binance!.base).toBe(100_000_000n);
    expect(e.consider(inv, PASS, T0)).toBe('scheduled');
    h.push(snapshot(T0 + 1_000, at(95, T0 + 1_000)));
    const [trade] = e.settle(T0 + 1_000, h);
    expect(trade!.status).toBe('failed');
    expect(trade!.baseAmount).toBe(105_263_157n);
    expect(trade!.realizedNetUsd).toBeCloseTo(-0.01, 12);
    const b = e.state().balances;
    expect(b.binance).toEqual({ base: 100_000_000n, quote: 1_000n * USDC });
    expect(b.raydium).toEqual({ base: 100_000_000n, quote: 1_000n * USDC - 10_000n });
    for (const bal of Object.values(b)) expect(bal.base).toBeGreaterThanOrEqual(0n);
    // with enough base the same execution fills at the re-priced amount
    const ok = engine({ seedQuoteUsd: 1_000, seedBaseUsd: 20 });
    ok.observeMid(100, T0);
    expect(ok.consider(inv, PASS, T0)).toBe('scheduled');
    const [filled] = ok.settle(T0 + 1_000, h);
    expect(filled!.status).toBe('filled');
    expect(filled!.baseAmount).toBe(105_263_157n);
    // ... and the rebalance returns that base to the sell venue
    expect(ok.state().balances.binance!.base).toBe(200_000_000n);
    expect(ok.state().balances.raydium!.base).toBe(200_000_000n);
  });

  it('seeds itself from the first considered opportunity when no mid was observed', () => {
    const e = engine();
    const { opp } = setup();
    expect(e.consider(opp, FAIL, T0)).toBe('rejected:gate');
    expect(e.isSeeded()).toBe(true);
    expect(e.state().markMidUsd).toBeCloseTo(100, 6);
  });

  it('is deterministic for the same seed and call sequence, and ids stay unique across a reset', () => {
    const run = (seed: number): PaperEngine => {
      const e = engine(
        {
          seedQuoteUsd: 100_000,
          chains: {
            solana: { latencyMs: 1_000, fillFailureProb: 0.5 },
            ethereum: { latencyMs: 1, fillFailureProb: 0 },
          },
        },
        seed,
      );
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
    expect(a.trades().map((t) => t.id)).toEqual(
      a.trades().map((_, i) => `solana-${String(i + 1).padStart(6, '0')}`),
    );
    expect(new Set(a.trades().map((t) => t.status)).size).toBeGreaterThan(1);
    expect(a.trades(3)).toEqual(a.trades().slice(-3));
    expect(a.trades(0)).toEqual([]);
    const settings = a.settings();
    a.reset();
    expect(a.isSeeded()).toBe(false);
    expect(a.trades()).toEqual([]);
    expect(a.pendingCount).toBe(0);
    expect(a.state().equityCurve).toEqual([]);
    expect(a.metrics()).toMatchObject({
      trades: 0,
      winRate: 0,
      totalNetUsd: 0,
      maxDrawdownUsd: 0,
      byPair: {},
    });
    expect(a.settings()).toEqual(settings);
    for (const bal of Object.values(a.state().balances))
      expect(bal).toEqual({ base: 0n, quote: 0n });
    a.observeMid(100, T0);
    const h = new History('solana', 10);
    h.push(snapshot(T0, quotes(101, T0)));
    const q = h.quotesAt(T0)!;
    a.consider(opportunity(q[0]!, q[1]!), PASS, T0);
    h.push(snapshot(T0 + 1_000, quotes(101, T0 + 1_000)));
    // Ids never repeat after a reset (a client merging trades by id would otherwise mix epochs).
    const afterReset = a.settle(T0 + 1_000, h)[0]?.id ?? '';
    expect(afterReset).toMatch(/^solana-\d{6}$/);
    expect(Number(afterReset.slice(-6))).toBeGreaterThan(b.trades().length);
    expect(b.trades().map((t) => t.id)).not.toContain(afterReset);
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
    expect(s.equityCurve.at(-1)!.equityUsd).toBeCloseTo(70_024.9, 6); // marked at the observed mid (100), not the traded mids
    e.snapshotEquity(T0 + 99_999);
    expect(e.state().equityCurve.at(-1)!.ts).toBe(T0 + 99_999);
    expect(e.state().ts).toBe(T0 + 9_000);
    const fresh = engine();
    fresh.snapshotEquity(T0);
    expect(fresh.state().equityCurve).toEqual([]); // not seeded yet
  });

  it('caps the trade log at maxTradeLog while metrics stay exact over every trade ever settled', () => {
    // The log used to grow for the life of the process and metrics() rescanned all of it per call.
    const cap = 5;
    const e = engine({ maxTradeLog: cap, maxLastTrades: 3 });
    const h = new History('solana', 100);
    e.observeMid(100, T0);
    const all: PaperTrade[] = [];
    const play = (i: number, sellVenue: 'orca' | 'binance', outcomeMid: number): void => {
      const ts = T0 + i * 2_000;
      h.push(snapshot(ts, quotes(101, ts)));
      const q = h.quotesAt(ts) ?? [];
      const buy = q.find((x) => x.venue === 'raydium');
      const sell = q.find((x) => x.venue === sellVenue);
      if (buy === undefined || sell === undefined) throw new Error('fixture quote missing');
      expect(e.consider(opportunity(buy, sell), PASS, ts)).toBe('scheduled');
      h.push(snapshot(ts + 1_000, quotes(outcomeMid, ts + 1_000)));
      const settled = e.settle(ts + 1_000, h);
      expect(settled).toHaveLength(1);
      all.push(...settled);
    };
    const outcomes = [101, 100.5, 100, 99.5, 101, 100.2, 100, 101, 100.7, 99.9, 101, 100.4, 100.1];
    outcomes.forEach((mid, i) => play(i, i % 3 === 0 ? 'binance' : 'orca', mid));
    expect(all).toHaveLength(13);

    // Reference: the scan metrics() used to do, over every trade (not just the retained ones).
    let wins = 0;
    let sumBps = 0;
    let total = 0;
    const pairs = new Map<string, { n: number; wins: number; bps: number; total: number }>();
    for (const t of all) {
      const bps = (t.realizedNetUsd / t.notionalUsd) * 10_000;
      const win = t.realizedNetUsd > 0;
      if (win) wins += 1;
      sumBps += bps;
      total += t.realizedNetUsd;
      const p = pairs.get(t.pairKey) ?? { n: 0, wins: 0, bps: 0, total: 0 };
      p.n += 1;
      p.wins += win ? 1 : 0;
      p.bps += bps;
      p.total += t.realizedNetUsd;
      pairs.set(t.pairKey, p);
    }
    const byPair: Record<string, PairStats> = {};
    for (const [key, p] of pairs)
      byPair[key] = {
        n: p.n,
        hitRate: p.wins / p.n,
        totalNetUsd: p.total,
        avgNetBps: p.bps / p.n,
      };
    expect(wins).toBeGreaterThan(0);
    expect(wins).toBeLessThan(all.length);
    expect(Object.keys(byPair).sort()).toEqual(['raydium->binance', 'raydium->orca']);

    const m = e.metrics();
    expect(m).toEqual({
      trades: 13,
      wins,
      losses: 13 - wins,
      winRate: wins / 13,
      avgNetBps: sumBps / 13,
      totalNetUsd: total,
      maxDrawdownUsd: m.maxDrawdownUsd,
      byPair,
    });
    expect(m.maxDrawdownUsd).toBeGreaterThan(0);
    expect(e.state().realizedPnlUsd).toBe(total);

    // the log itself keeps only the most recent `cap` trades
    expect(e.trades().map((t) => t.id)).toEqual(all.slice(-cap).map((t) => t.id));
    expect(e.trades(2).map((t) => t.id)).toEqual(all.slice(-2).map((t) => t.id));
    expect(e.trades(1_000)).toHaveLength(cap);
    expect(e.state().lastTrades.map((t) => t.id)).toEqual(all.slice(-3).map((t) => t.id));
    expect(e.state().metrics).toEqual(m);

    e.reset();
    expect(e.metrics()).toEqual({
      trades: 0,
      wins: 0,
      losses: 0,
      winRate: 0,
      avgNetBps: 0,
      totalNetUsd: 0,
      maxDrawdownUsd: 0,
      byPair: {},
    });
    expect(e.trades()).toEqual([]);
    expect(parsePaperConfig().maxTradeLog).toBe(10_000);
    expect(() => parsePaperConfig({ maxTradeLog: 0 })).toThrow();
  });
});
