import { describe, expect, it } from 'vitest';
import { opportunity, quote } from './__fixtures__/market.js';
import {
  DEFAULT_MAX_QUOTE_AGE_MS,
  DEFAULT_REBALANCE_COST_BPS,
  evaluatePair,
  findOpportunities,
  impliedRebalanceCostBps,
  isFreshQuote,
  quoteDefect,
} from './arbitrage.js';
import { MoneyError, UnknownVenueError } from './errors.js';
import { createRng } from './rng.js';
import type { Opportunity, VenueQuote } from './types.js';
import {
  SOLANA_VENUE_IDS,
  ETHEREUM_VENUE_IDS,
  venuesForChain,
  withFeeOverrides,
} from './venues.js';

const CFG = { notionalUsd: 1_000, rebalanceCostBps: 2, maxQuoteAgeMs: 5_000, now: 10_000 };

/** The fee lines of an opportunity sum to totalUsd and reconcile with netUsd and breakevenBps. */
function expectConsistent(opp: Opportunity, buy: VenueQuote, sell: VenueQuote): void {
  const f = opp.fees;
  const sum =
    f.buyLpOrTakerUsd +
    f.sellLpOrTakerUsd +
    f.buyNetworkFeeUsd +
    f.sellNetworkFeeUsd +
    f.impactUsd +
    f.rebalanceUsd;
  expect(sum).toBeCloseTo(f.totalUsd, 9);
  const baseBought = opp.notionalUsd / buy.buyPrice;
  // netUsd = baseBought × (sell.mid − buy.mid) − totalFees
  expect(baseBought * (sell.mid - buy.mid) - f.totalUsd).toBeCloseTo(opp.netUsd, 9);
  // netUsd == 0 exactly when the mid spread equals the breakeven spread
  expect((baseBought * buy.mid * (opp.midSpreadBps - opp.breakevenBps)) / 10_000).toBeCloseTo(
    opp.netUsd,
    9,
  );
  expect(opp.netBps).toBeCloseTo((opp.netUsd / opp.notionalUsd) * 10_000, 9);
}

describe('evaluatePair', () => {
  it('matches the ARCHITECTURE §3.4 formulas on hand-computed numbers', () => {
    const buy = quote('raydium', 100, { feeBps: 25, networkFeeUsd: 0.01, ts: 9_000 });
    const sell = quote('orca', 101, { feeBps: 30, networkFeeUsd: 0.01, ts: 9_500 });
    const opp = evaluatePair(buy, sell, {
      notionalUsd: 1_000,
      rebalanceCostBps: 2,
      executionClass: 'atomic',
      now: 10_000,
    });
    const baseBought = 1_000 / 100.25;
    const grossOut = baseBought * 100.697;
    expect(buy.buyPrice).toBeCloseTo(100.25, 9);
    expect(sell.sellPrice).toBeCloseTo(100.697, 9);
    expect(opp.grossBps).toBeCloseTo((100.697 / 100.25 - 1) * 10_000, 9);
    expect(opp.midSpreadBps).toBeCloseTo(100, 9);
    expect(opp.netUsd).toBeCloseTo(grossOut - 1_000 - 0.02, 9);
    expect(opp.netBps).toBeCloseTo(((grossOut - 1_000 - 0.02) / 1_000) * 10_000, 9);
    expect(opp.fees.buyLpOrTakerUsd).toBeCloseTo(2.5, 9);
    expect(opp.fees.sellLpOrTakerUsd).toBeCloseTo((baseBought * 101 * 30) / 10_000, 9);
    expect(opp.fees.buyNetworkFeeUsd).toBe(0.01);
    expect(opp.fees.sellNetworkFeeUsd).toBe(0.01);
    expect(opp.fees.rebalanceUsd).toBe(0);
    // the fixture applies fees multiplicatively, so the residual "impact" line is a rounding sliver
    expect(Math.abs(opp.fees.impactUsd)).toBeLessThan(0.02);
    expect(opp.breakevenBps).toBeGreaterThan(0);
    expect(opp.breakevenBps).toBeLessThan(opp.midSpreadBps);
    expect(opp.executionClass).toBe('atomic');
    expect(opp.ts).toBe(10_000);
    expect(opp.quoteAgeMs).toBe(1_000);
    expect(opp.baseAmount).toBe(9_975_062_344n); // floor(1000 / 100.25 SOL in lamports)
    expect(opp.pair).toBe('SOL/USDC');
    expectConsistent(opp, buy, sell);
  });

  it('charges the rebalance cost only for inventory executions', () => {
    const buy = quote('binance', 100, { feeBps: 10 });
    const sell = quote('orca', 100.5, { feeBps: 30, networkFeeUsd: 0.01 });
    const inv = evaluatePair(buy, sell, {
      notionalUsd: 1_000,
      rebalanceCostBps: 2,
      executionClass: 'inventory',
      now: 0,
    });
    const atomic = evaluatePair(buy, sell, {
      notionalUsd: 1_000,
      rebalanceCostBps: 2,
      executionClass: 'atomic',
      now: 0,
    });
    expect(inv.fees.rebalanceUsd).toBeCloseTo(0.2, 12);
    expect(atomic.fees.rebalanceUsd).toBe(0);
    expect(atomic.netUsd - inv.netUsd).toBeCloseTo(0.2, 12);
    expect(impliedRebalanceCostBps(inv)).toBeCloseTo(2, 12);
    expect(impliedRebalanceCostBps(atomic)).toBe(0);
    expectConsistent(inv, buy, sell);
    expectConsistent(atomic, buy, sell);
  });

  it('rejects invalid inputs', () => {
    const buy = quote('raydium', 100);
    const sell = quote('orca', 101);
    const cfg = { rebalanceCostBps: 2, executionClass: 'atomic' as const, now: 0 };
    expect(() => evaluatePair(buy, sell, { ...cfg, notionalUsd: 0 })).toThrow(MoneyError);
    expect(() => evaluatePair(buy, sell, { ...cfg, notionalUsd: Number.NaN })).toThrow(MoneyError);
    expect(() =>
      evaluatePair(buy, quote('uniswap-v3-500', 101, { chain: 'ethereum' }), {
        ...cfg,
        notionalUsd: 1,
      }),
    ).toThrow(MoneyError);
    expect(() => evaluatePair({ ...buy, buyPrice: 0 }, sell, { ...cfg, notionalUsd: 1 })).toThrow(
      MoneyError,
    );
    expect(() => evaluatePair(buy, { ...sell, mid: -1 }, { ...cfg, notionalUsd: 1 })).toThrow(
      MoneyError,
    );
  });

  it('rejects non-finite prices and fees instead of returning NaN / Infinity opportunities', () => {
    // `x <= 0` is false for NaN, so these used to come back as opportunities with NaN / ±Infinity
    // net, breakeven and fee lines (JSON turns those into null, which the wire schema then rejects).
    const buy = quote('raydium', 100, { networkFeeUsd: 0.01 });
    const sell = quote('orca', 101, { networkFeeUsd: 0.01 });
    const cfg = { notionalUsd: 1_000, rebalanceCostBps: 2, executionClass: 'atomic' as const };
    const bad = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];
    const withFee = (q: VenueQuote, patch: Partial<VenueQuote['fee']>): VenueQuote => ({
      ...q,
      fee: { ...q.fee, ...patch },
    });
    for (const v of bad) {
      const cases: [string, VenueQuote, VenueQuote][] = [
        ['buy.buyPrice', { ...buy, buyPrice: v }, sell],
        ['sell.sellPrice', buy, { ...sell, sellPrice: v }],
        ['buy.mid', { ...buy, mid: v }, sell],
        ['sell.mid', buy, { ...sell, mid: v }],
        ['buy.fee.networkFeeUsd', withFee(buy, { networkFeeUsd: v }), sell],
        ['sell.fee.networkFeeUsd', buy, withFee(sell, { networkFeeUsd: v })],
        ['buy.fee.lpOrTakerBps', withFee(buy, { lpOrTakerBps: v }), sell],
        ['sell.fee.lpOrTakerBps', buy, withFee(sell, { lpOrTakerBps: v })],
      ];
      for (const [what, b, s] of cases) {
        expect(() => evaluatePair(b, s, { ...cfg, now: 0 }), `${what} = ${String(v)}`).toThrow(
          MoneyError,
        );
      }
    }
    expect(() => evaluatePair(buy, sell, { ...cfg, now: Number.NaN })).toThrow(MoneyError);
    expect(() => evaluatePair(buy, sell, { ...cfg, rebalanceCostBps: Number.NaN, now: 0 })).toThrow(
      MoneyError,
    );
    expect(quoteDefect(buy)).toBeNull();
    expect(quoteDefect({ ...buy, sellPrice: Number.NaN })).toContain('sellPrice');
    expect(quoteDefect({ ...buy, mid: 0 })).toContain('mid');
    const ok = evaluatePair(buy, sell, { ...cfg, now: 0 });
    for (const v of [ok.netUsd, ok.netBps, ok.breakevenBps, ok.fees.totalUsd, ok.fees.impactUsd])
      expect(Number.isFinite(v)).toBe(true);
  });
});

describe('findOpportunities', () => {
  it('property: identical mids everywhere ⇒ every opportunity has netUsd < 0 and breakevenBps > 0', () => {
    const rng = createRng(2026);
    for (let trial = 0; trial < 25; trial += 1) {
      const chain = trial % 2 === 0 ? 'solana' : 'ethereum';
      const ids = chain === 'solana' ? SOLANA_VENUE_IDS : ETHEREUM_VENUE_IDS;
      const mid = rng.uniform(20, 5_000);
      const quotes = ids.map((venue) =>
        quote(venue, mid, {
          chain,
          ts: CFG.now,
          impactBps: rng.uniform(0, 10),
          networkFeeUsd:
            venue === 'binance' || venue === 'coinbase' || venue === 'kraken'
              ? 0
              : rng.uniform(0, 2),
        }),
      );
      const opps = findOpportunities(quotes, { ...CFG, notionalUsd: rng.uniform(100, 50_000) });
      expect(opps).toHaveLength(ids.length * (ids.length - 1));
      for (const opp of opps) {
        expect(opp.netUsd).toBeLessThan(0);
        expect(opp.breakevenBps).toBeGreaterThan(0);
        expect(opp.midSpreadBps).toBeCloseTo(0, 9);
        expect(opp.grossBps).toBeLessThan(0);
        const buy = quotes.find((q) => q.venue === opp.buyVenue)!;
        const sell = quotes.find((q) => q.venue === opp.sellVenue)!;
        expectConsistent(opp, buy, sell);
      }
    }
  });

  it('excludes stale and future quotes, keeps quotes exactly at the age limit', () => {
    const fresh = quote('raydium', 100, { ts: CFG.now });
    const edge = quote('orca', 100, { ts: CFG.now - CFG.maxQuoteAgeMs });
    const stale = quote('meteora', 100, { ts: CFG.now - CFG.maxQuoteAgeMs - 1 });
    const future = quote('jupiter', 100, { ts: CFG.now + 1 });
    expect(isFreshQuote(fresh, CFG.now, CFG.maxQuoteAgeMs)).toBe(true);
    expect(isFreshQuote(edge, CFG.now, CFG.maxQuoteAgeMs)).toBe(true);
    expect(isFreshQuote(stale, CFG.now, CFG.maxQuoteAgeMs)).toBe(false);
    expect(isFreshQuote(future, CFG.now, CFG.maxQuoteAgeMs)).toBe(false);
    const opps = findOpportunities([fresh, edge, stale, future], CFG);
    const venues = new Set(opps.flatMap((o) => [o.buyVenue, o.sellVenue]));
    expect(venues).toEqual(new Set(['raydium', 'orca']));
    expect(opps).toHaveLength(2);
    expect(DEFAULT_MAX_QUOTE_AGE_MS.solana).toBe(5_000);
    expect(DEFAULT_MAX_QUOTE_AGE_MS.ethereum).toBe(30_000);
    expect(DEFAULT_REBALANCE_COST_BPS).toBe(2);
  });

  it('sorts by netUsd descending with deterministic tie-breaks', () => {
    const quotes = [
      quote('raydium', 100, { ts: CFG.now }),
      quote('orca', 101, { ts: CFG.now }),
      quote('meteora', 102, { ts: CFG.now }),
      quote('binance', 100, { ts: CFG.now }),
    ];
    const opps = findOpportunities(quotes, CFG);
    expect(opps).toHaveLength(12);
    for (let i = 1; i < opps.length; i += 1) {
      const prev = opps[i - 1]!;
      const cur = opps[i]!;
      expect(prev.netUsd).toBeGreaterThanOrEqual(cur.netUsd);
      if (prev.netUsd === cur.netUsd) {
        expect(
          `${prev.buyVenue}>${prev.sellVenue}`.localeCompare(`${cur.buyVenue}>${cur.sellVenue}`),
        ).toBeLessThan(0);
      }
    }
    // Binance 10 bps taker + Meteora 20 bps LP + 2 bps rebalance beats Raydium 25 bps + Meteora 20 bps
    expect(opps[0]).toMatchObject({
      buyVenue: 'binance',
      sellVenue: 'meteora',
      executionClass: 'inventory',
    });
    expect(opps[1]).toMatchObject({
      buyVenue: 'raydium',
      sellVenue: 'meteora',
      executionClass: 'atomic',
    });
    expect(opps[0]!.netUsd).toBeGreaterThan(0);
    // every venue pair appears exactly once in each direction, never with itself
    const keys = opps.map((o) => `${o.buyVenue}->${o.sellVenue}`);
    expect(new Set(keys).size).toBe(12);
    expect(opps.every((o) => o.buyVenue !== o.sellVenue)).toBe(true);
    // the same output for the same input, independent of input order
    const reversed = findOpportunities([...quotes].reverse(), CFG);
    expect(reversed.map((o) => `${o.buyVenue}->${o.sellVenue}`)).toEqual(keys);
  });

  it('labels execution classes from the venue kinds and never pairs quotes across chains', () => {
    const quotes = [
      quote('raydium', 100, { ts: CFG.now }),
      quote('binance', 100, { ts: CFG.now }),
      quote('uniswap-v3-500', 3_000, { chain: 'ethereum', ts: CFG.now }),
      quote('kraken', 3_000, { chain: 'ethereum', ts: CFG.now }),
    ];
    const opps = findOpportunities(quotes, CFG);
    expect(opps).toHaveLength(4);
    for (const o of opps) {
      const hasCex =
        ['binance', 'kraken'].includes(o.buyVenue) || ['binance', 'kraken'].includes(o.sellVenue);
      expect(o.executionClass).toBe(hasCex ? 'inventory' : 'atomic');
      const buy = quotes.find((q) => q.venue === o.buyVenue)!;
      const sell = quotes.find((q) => q.venue === o.sellVenue)!;
      expect(buy.chain).toBe(sell.chain);
      expect(o.chain).toBe(buy.chain);
    }
  });

  it('uses the given venue registry and rejects unknown venues', () => {
    const quotes = [quote('raydium', 100, { ts: CFG.now }), quote('orca', 101, { ts: CFG.now })];
    const custom = withFeeOverrides(venuesForChain('solana'), { raydium: 1 });
    expect(findOpportunities(quotes, { ...CFG, venues: custom })).toHaveLength(2);
    expect(() => findOpportunities([...quotes, { ...quotes[0]!, venue: 'nope' }], CFG)).toThrow(
      UnknownVenueError,
    );
    expect(() => findOpportunities(quotes, { ...CFG, venues: venuesForChain('ethereum') })).toThrow(
      UnknownVenueError,
    );
  });

  it('skips a quote that cannot be priced and still returns every other pair, sorted', () => {
    // One bad quote used to either abort the whole scan (price ≤ 0 throws) or poison the sort
    // (a NaN net makes the comparator inconsistent, and callers rely on the descending order).
    const good = SOLANA_VENUE_IDS.map((venue, i) =>
      quote(venue, 100 + i * 0.3, { ts: CFG.now, networkFeeUsd: 0.01 }),
    );
    expect(good).toHaveLength(7);
    const baseline = findOpportunities(good, CFG);
    expect(baseline).toHaveLength(42);
    const defects: [string, Partial<VenueQuote>][] = [
      ['sellPrice', { sellPrice: Number.NaN }],
      ['sellPrice', { sellPrice: Number.POSITIVE_INFINITY }],
      ['buyPrice', { buyPrice: 0 }],
      ['mid', { mid: -1 }],
      ['networkFeeUsd', { fee: { lpOrTakerBps: 25, networkFeeUsd: Number.NaN, impactBps: 0 } }],
    ];
    for (const [field, patch] of defects) {
      for (const badIndex of [0, 3, 6]) {
        const badVenue = good[badIndex]?.venue ?? '';
        const quotes = good.map((q, i) => (i === badIndex ? { ...q, ...patch } : q));
        const skipped: string[] = [];
        const opps = findOpportunities(quotes, {
          ...CFG,
          onInvalidQuote: (q, reason) => skipped.push(`${q.venue}: ${reason}`),
        });
        expect(skipped).toHaveLength(1);
        expect(skipped[0]).toContain(badVenue);
        expect(skipped[0]).toContain(field);
        expect(opps).toHaveLength(30);
        expect(opps.some((o) => o.buyVenue === badVenue || o.sellVenue === badVenue)).toBe(false);
        expect(opps.every((o) => Number.isFinite(o.netUsd) && Number.isFinite(o.netBps))).toBe(
          true,
        );
        for (let i = 1; i < opps.length; i += 1)
          expect(opps[i - 1]?.netUsd).toBeGreaterThanOrEqual(opps[i]?.netUsd ?? Number.NaN);
        expect(opps).toEqual(
          baseline.filter((o) => o.buyVenue !== badVenue && o.sellVenue !== badVenue),
        );
        // without a callback the quote is dropped just the same
        expect(findOpportunities(quotes, CFG)).toEqual(opps);
      }
    }
    // a stale bad quote is not reported: it was never going to be used
    const staleBad = good.map((q, i) => (i === 0 ? { ...q, mid: Number.NaN, ts: 0 } : q));
    const reported: string[] = [];
    findOpportunities(staleBad, { ...CFG, onInvalidQuote: (q) => reported.push(q.venue) });
    expect(reported).toEqual([]);
  });

  it('the fixture opportunity helper agrees with findOpportunities', () => {
    const buy = quote('binance', 100, { ts: 5 });
    const sell = quote('orca', 101, { ts: 5 });
    const direct = opportunity(buy, sell, { now: 5 });
    const found = findOpportunities([buy, sell], { ...CFG, now: 5 }).find(
      (o) => o.buyVenue === 'binance',
    )!;
    expect(direct).toEqual(found);
  });
});
