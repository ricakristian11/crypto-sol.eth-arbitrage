import { describe, expect, it } from 'vitest';
import { DEFAULT_MAX_QUOTE_AGE_MS, findOpportunities } from '../arbitrage.js';
import { CHAINS, type Chain } from '../types.js';
import { venuesForChain } from '../venues.js';
import { MarketSimulator, type SimTick } from './marketSim.js';
import { ETHEREUM_PROFILE, SOLANA_PROFILE, mergeProfile, profileFor } from './venueProfiles.js';

const START = 1_700_000_000_000;

function run(chain: Chain, seed: number, ticks: number, tickMs = 1_000): SimTick[] {
  const sim = new MarketSimulator(chain, seed);
  const out: SimTick[] = [];
  for (let i = 0; i < ticks; i += 1) out.push(sim.tick(START + i * tickMs));
  return out;
}

function serialize(ticks: SimTick[]): string {
  return JSON.stringify(ticks, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v));
}

describe('MarketSimulator', () => {
  it('is deterministic for a seed and differs across seeds', () => {
    for (const chain of CHAINS) {
      const a = run(chain, 42, 300);
      const b = run(chain, 42, 300);
      const c = run(chain, 43, 300);
      expect(serialize(a)).toBe(serialize(b));
      expect(serialize(a)).not.toBe(serialize(c));
      expect(a[299]!.fairPriceUsd).not.toBe(c[299]!.fairPriceUsd);
    }
  });

  it('emits positive, ordered prices for every venue with the right fee breakdown', () => {
    for (const chain of CHAINS) {
      const ticks = run(chain, 7, 900);
      const venues = venuesForChain(chain);
      for (const t of ticks) {
        expect(t.fairPriceUsd).toBeGreaterThan(0);
        expect(['calm', 'volatile']).toContain(t.regime);
        expect(t.networkFee.chain).toBe(chain);
        expect(t.quotes.map((q) => q.venue)).toEqual(venues.map((v) => v.id));
        for (const q of t.quotes) {
          expect(q.chain).toBe(chain);
          expect(q.source).toBe('simulated');
          expect(q.mid).toBeGreaterThan(0);
          expect(Number.isFinite(q.buyPrice) && Number.isFinite(q.sellPrice)).toBe(true);
          expect(q.buyPrice).toBeGreaterThan(q.mid);
          expect(q.sellPrice).toBeLessThan(q.mid);
          expect(q.sellPrice).toBeGreaterThan(0);
          expect(q.ts).toBeLessThanOrEqual(t.ts);
          expect(q.fee.impactBps).toBeGreaterThanOrEqual(0);
          const venue = venues.find((v) => v.id === q.venue)!;
          expect(q.fee.lpOrTakerBps).toBe(venue.feeBps);
          if (venue.kind === 'cex') {
            expect(q.fee.networkFeeUsd).toBe(0);
            expect(q.bid).toBeDefined();
            expect(q.ask).toBeDefined();
          } else {
            expect(q.fee.networkFeeUsd).toBeGreaterThan(0);
            // a re-emitted (stale / between-block) quote keeps the fee it was priced with
            if (q.ts === t.ts) expect(t.networkFeeUsd[q.venue]).toBe(q.fee.networkFeeUsd);
          }
        }
      }
      // the fair price moves and the venue mids track it within a few percent
      const fairs = ticks.map((t) => t.fairPriceUsd);
      expect(Math.max(...fairs)).toBeGreaterThan(Math.min(...fairs));
      const last = ticks[899]!;
      for (const q of last.quotes)
        expect(Math.abs(q.mid / last.fairPriceUsd - 1)).toBeLessThan(0.05);
    }
  });

  it('dislocations produce some positive-net opportunities but most ticks have none', () => {
    for (const chain of CHAINS) {
      const ticks = run(chain, 42, 1_800);
      let positive = 0;
      let dislocated = 0;
      for (const t of ticks) {
        if (t.dislocations.length > 0) dislocated += 1;
        const opps = findOpportunities(t.quotes, {
          notionalUsd: 1_000,
          rebalanceCostBps: 2,
          maxQuoteAgeMs: DEFAULT_MAX_QUOTE_AGE_MS[chain],
          now: t.ts,
        });
        expect(opps.length).toBeGreaterThan(0);
        if (opps.some((o) => o.netUsd > 0)) positive += 1;
      }
      expect(dislocated).toBeGreaterThan(10);
      expect(positive).toBeGreaterThan(5);
      expect(positive / ticks.length).toBeLessThan(0.5);
    }
  });

  it('updates DEX quotes only on slot / block boundaries and re-emits them in between', () => {
    const ticks = run('ethereum', 3, 60);
    for (const t of ticks) {
      for (const q of t.quotes) {
        if (q.venue === 'uniswap-v3-500' || q.venue === 'curve-tricrypto') {
          expect((q.ts - START) % 12_000).toBe(0);
          expect(t.ts - q.ts).toBeLessThan(12_000);
        }
      }
    }
    const fresh = ticks.filter(
      (t) => t.quotes.find((q) => q.venue === 'uniswap-v3-500')!.ts === t.ts,
    );
    expect(fresh).toHaveLength(5); // 0, 12, 24, 36, 48 s
    const sol = run('solana', 3, 20, 100);
    for (const t of sol)
      for (const q of t.quotes) if (q.venue === 'orca') expect((q.ts - START) % 400).toBe(0);
    // CEX quotes refresh every tick unless the venue is briefly stale
    const cexFresh = ticks.filter(
      (t) => t.quotes.find((q) => q.venue === 'binance')!.ts === t.ts,
    ).length;
    expect(cexFresh).toBeGreaterThan(50);
  });

  it('rejects time going backwards and exposes its profile and state', () => {
    const sim = new MarketSimulator('solana', 1, { initialPriceUsd: 200 }, { notionalUsd: 5_000 });
    expect(sim.profile.initialPriceUsd).toBe(200);
    expect(sim.notionalUsd).toBe(5_000);
    expect(sim.fairPriceUsd).toBe(200);
    expect(sim.currentRegime).toBe('calm');
    sim.tick(START);
    sim.tick(START);
    expect(() => sim.tick(START - 1)).toThrow(RangeError);
    expect(sim.seed).toBe(1);
    expect(sim.chain).toBe('solana');
  });
});

describe('MarketSimulator at coarse ticks (state advances in sub-steps of at most 1 s)', () => {
  /** Largest |mid / fair − 1| in bps over the quotes priced at this tick (re-emitted ones lag by design). */
  function maxFreshDeviationBps(t: SimTick): number {
    let worst = 0;
    for (const q of t.quotes) {
      if (q.ts !== t.ts) continue;
      worst = Math.max(worst, Math.abs(q.mid / t.fairPriceUsd - 1) * 10_000);
    }
    return worst;
  }

  function expectSane(t: SimTick): void {
    expect(Number.isFinite(t.fairPriceUsd) && t.fairPriceUsd > 0).toBe(true);
    for (const q of t.quotes) {
      expect(Number.isFinite(q.mid) && q.mid > 0, `${q.venue} mid`).toBe(true);
      expect(Number.isFinite(q.buyPrice) && q.buyPrice > q.mid, `${q.venue} buy`).toBe(true);
      expect(Number.isFinite(q.sellPrice) && q.sellPrice > 0, `${q.venue} sell`).toBe(true);
      expect(Number.isFinite(q.fee.networkFeeUsd), `${q.venue} fee`).toBe(true);
    }
    // basis (a few bps) plus at most a couple of overlapping 80 bps tail dislocations
    expect(maxFreshDeviationBps(t)).toBeLessThan(150);
  }

  it.each([5_000, 8_000, 10_000, 12_000, 60_000])(
    'stays finite and within 150 bps of fair at %i ms ticks on both chains',
    (tickMs) => {
      // The explicit-Euler OU step used to oscillate with growing amplitude once θ·dt ≥ 2 (dt > 6.7 s
      // for a CEX basis) and threw `MoneyError: invalid bid/ask` within a few dozen ticks.
      for (const chain of CHAINS) {
        for (const seed of [42, 7]) {
          const sim = new MarketSimulator(chain, seed);
          for (let i = 0; i < 400; i += 1) {
            const t = sim.tick(START + i * tickMs);
            expect(t.dtSec).toBe(i === 0 ? 0 : tickMs / 1_000);
            expectSane(t);
          }
        }
      }
    },
  );

  it('one long gap (60 s, 1 h, 30 days) in a 1 s run leaves every venue near fair', () => {
    for (const chain of CHAINS) {
      for (const gapMs of [60_000, 3_600_000, 30 * 86_400_000]) {
        const sim = new MarketSimulator(chain, 42);
        let now = START;
        for (let i = 0; i < 120; i += 1) {
          now = START + i * 1_000;
          expectSane(sim.tick(now));
        }
        now += gapMs;
        const after = sim.tick(now);
        expect(after.dtSec).toBe(gapMs / 1_000);
        expectSane(after);
        for (let i = 1; i <= 60; i += 1) expectSane(sim.tick(now + i * 1_000));
      }
    }
  });

  it('is deterministic at coarse ticks and leaves ticks of at most 1 s bit-identical', () => {
    for (const chain of CHAINS) {
      expect(serialize(run(chain, 42, 200, 12_000))).toBe(serialize(run(chain, 42, 200, 12_000)));
    }
    // Pinned from the single-step implementation: seed 42 after 600 ticks of 1 s.
    const pinned: Record<Chain, { fair: number; binanceMid: number }> = {
      solana: { fair: 151.50119094912074, binanceMid: 151.49900350946166 },
      ethereum: { fair: 3025.0103883592437, binanceMid: 3024.9667119521396 },
    };
    for (const chain of CHAINS) {
      const last = run(chain, 42, 600).at(-1);
      expect(last?.fairPriceUsd).toBe(pinned[chain].fair);
      expect(last?.quotes.find((q) => q.venue === 'binance')?.mid).toBe(pinned[chain].binanceMid);
    }
  });

  it('a coarse tick draws its dislocations per sub-step instead of saturating at one per tick', () => {
    // 1.5 events/min: `chance(rate · dt)` with dt = 60 s is `chance(1.5)`, i.e. exactly one event per
    // tick, always starting on the tick. Sub-stepped, events start at any second of the minute and
    // most have decayed below the floor by the time the tick is emitted.
    const sim = new MarketSimulator('solana', 42);
    sim.tick(START);
    const starts = new Set<number>();
    let ticksWithout = 0;
    for (let i = 1; i <= 300; i += 1) {
      const now = START + i * 60_000;
      const active = sim.tick(now).dislocations;
      if (active.length === 0) ticksWithout += 1;
      for (const d of active) {
        expect(d.startTs).toBeLessThanOrEqual(now);
        expect(Math.abs(d.bps)).toBeGreaterThanOrEqual(SOLANA_PROFILE.dislocation.floorBps);
        starts.add(d.startTs);
      }
    }
    expect(starts.size).toBeGreaterThan(50);
    expect([...starts].filter((ts) => (ts - START) % 60_000 !== 0).length).toBeGreaterThan(
      starts.size / 2,
    );
    expect(ticksWithout).toBeGreaterThan(0);
  });
});

describe('venue profiles', () => {
  it('cover every venue of each chain with physically sensible values', () => {
    expect(profileFor('solana')).toBe(SOLANA_PROFILE);
    expect(profileFor('ethereum')).toBe(ETHEREUM_PROFILE);
    for (const chain of CHAINS) {
      const p = profileFor(chain);
      for (const v of venuesForChain(chain)) {
        const vp = p.venues[v.id]!;
        expect(vp).toBeDefined();
        if (v.kind === 'cex') {
          expect(vp.spreadBps).toBeGreaterThan(0);
          expect(vp.tvlUsd).toBe(0);
        } else {
          expect(vp.spreadBps).toBe(0);
          expect(vp.tvlUsd).toBeGreaterThan(1_000_000);
        }
      }
      expect(p.dislocation.floorBps).toBeGreaterThan(0);
      expect(p.regime.volatileVolBpsPerSqrtSec).toBeGreaterThan(p.regime.calmVolBpsPerSqrtSec);
    }
    expect(SOLANA_PROFILE.dexUpdateIntervalMs).toBe(400);
    expect(ETHEREUM_PROFILE.dexUpdateIntervalMs).toBe(12_000);
    expect(SOLANA_PROFILE.fee.kind).toBe('solana');
    expect(ETHEREUM_PROFILE.fee.kind).toBe('ethereum');
  });

  it('mergeProfile overrides per section and per venue without touching the base', () => {
    const merged = mergeProfile(SOLANA_PROFILE, {
      initialPriceUsd: 99,
      regime: { calmVolBpsPerSqrtSec: 1 },
      dislocation: { ratePerSec: 0 },
      dexUpdateIntervalMs: 800,
      fee: { spikeMultiplier: 2 },
      venues: { orca: { tvlUsd: 1 }, 'uniswap-v3-500': { tvlUsd: 2 } },
    });
    expect(merged.initialPriceUsd).toBe(99);
    expect(merged.regime.calmVolBpsPerSqrtSec).toBe(1);
    expect(merged.regime.volatileVolBpsPerSqrtSec).toBe(
      SOLANA_PROFILE.regime.volatileVolBpsPerSqrtSec,
    );
    expect(merged.dislocation.ratePerSec).toBe(0);
    expect(merged.dexUpdateIntervalMs).toBe(800);
    expect(merged.fee.spikeMultiplier).toBe(2);
    expect(merged.venues.orca!.tvlUsd).toBe(1);
    expect(merged.venues.orca!.basisMeanBps).toBe(SOLANA_PROFILE.venues.orca!.basisMeanBps);
    expect(merged.venues).not.toHaveProperty('uniswap-v3-500');
    expect(SOLANA_PROFILE.venues.orca!.tvlUsd).toBe(40_000_000);
    expect(SOLANA_PROFILE.initialPriceUsd).toBe(150);
    expect(mergeProfile(ETHEREUM_PROFILE)).toEqual(ETHEREUM_PROFILE);
    const quiet = new MarketSimulator('solana', 5, { dislocation: { ratePerSec: 0 } });
    for (let i = 0; i < 100; i += 1) expect(quiet.tick(START + i * 1_000).dislocations).toEqual([]);
  });

  it('staleTicksMax: 0 means single stale ticks instead of an empty rng range', () => {
    const always = new MarketSimulator('solana', 3, {
      venues: { binance: { staleTicksMax: 0, staleProbPerTick: 1 } },
    });
    expect(always.tick(START).quotes.find((q) => q.venue === 'binance')!.ts).toBe(START);
    for (let i = 1; i <= 50; i += 1) {
      const t = always.tick(START + i * 1_000); // used to throw 'rng.int: empty range' on the second tick
      expect(t.quotes.find((q) => q.venue === 'binance')!.ts).toBe(START); // stale every tick, as configured
    }
    const sometimes = new MarketSimulator('solana', 3, {
      venues: { binance: { staleTicksMax: 0, staleProbPerTick: 0.5 } },
    });
    sometimes.tick(START);
    let staleTicks = 0;
    let runLength = 0;
    let maxRun = 0;
    for (let i = 1; i <= 400; i += 1) {
      const t = sometimes.tick(START + i * 1_000);
      const stale = t.quotes.find((q) => q.venue === 'binance')!.ts < t.ts;
      if (stale) {
        staleTicks += 1;
        runLength += 1;
        maxRun = Math.max(maxRun, runLength);
      } else {
        runLength = 0;
      }
    }
    expect(staleTicks).toBeGreaterThan(100);
    expect(staleTicks).toBeLessThan(400);
    expect(maxRun).toBeGreaterThanOrEqual(1); // runs chain only through fresh 50 % draws
  });
});
