import { describe, expect, it } from 'vitest';
import { quote, snapshot } from './__fixtures__/market.js';
import { buildDigest } from './digest.js';
import { FEATURE_NAMES, emptyFeatureVector } from './features/names.js';
import { History } from './history.js';
import { MarketSimulator } from './sim/marketSim.js';
import { runSimulatedSession } from './sim/session.js';
import { CHAINS, EXECUTION_CLASSES, TRADE_STATUSES, type PaperTrade } from './types.js';
import { ETHEREUM_VENUE_IDS, SOLANA_VENUE_IDS } from './venues.js';
import { MarketDigestSchema } from './wire.js';

const T0 = 1_700_000_000_000; // 2023-11-14T22:13:20Z

const ALLOWED_STRINGS = new Set<string>([
  ...CHAINS,
  ...SOLANA_VENUE_IDS,
  ...ETHEREUM_VENUE_IDS,
  ...EXECUTION_CLASSES,
  ...TRADE_STATUSES,
  ...FEATURE_NAMES,
]);

/** Every string value and every object key in a JSON document. */
function strings(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) for (const v of value) strings(v, out);
  else if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out.push(k);
      strings(v, out);
    }
  }
  return out;
}

const SCHEMA_KEYS = new Set<string>([
  'chain',
  'windowSamples',
  'fromTs',
  'toTs',
  'notionalUsd',
  'minNetBps',
  'rebalanceCostBps',
  'pairs',
  'hourUtcProfile',
  'trades',
  'signal',
  'features',
  'buyVenue',
  'sellVenue',
  'executionClass',
  'samples',
  'midSpreadBps',
  'netBps',
  'breakevenBps',
  'positiveNet',
  'aboveMinNet',
  'mean',
  'std',
  'max',
  'total',
  'filled',
  'reverted',
  'failed',
  'wins',
  'realizedNetUsd',
  'recent',
  'status',
  'expectedNetBps',
  'realizedNetBps',
  'latencyMs',
  'hourUtc',
  'coefficients',
  'intercept',
  'metrics',
  'n',
  'oosHitRate',
  'mae',
  'r2',
]);

function trade(
  i: number,
  status: PaperTrade['status'],
  realizedNetUsd: number,
  sellVenue = 'orca',
): PaperTrade {
  return {
    id: `solana-${String(i)}`,
    chain: 'solana',
    buyVenue: 'raydium',
    sellVenue,
    pairKey: `raydium->${sellVenue}`,
    executionClass: sellVenue === 'binance' ? 'inventory' : 'atomic',
    notionalUsd: 1_000,
    baseAmount: 10n,
    expectedNetUsd: 1,
    realizedNetUsd,
    status,
    latencyMs: 600,
    gate: { lrPredBps: 3, patternIds: [] },
    ts: T0 + i * 3_600_000,
    settledTs: T0 + i * 3_600_000 + 600,
  };
}

describe('buildDigest', () => {
  it('summarises hand-built history exactly: per-pair spread/net stats, fee hurdle, counts and hour profile', () => {
    const h = new History('solana', 10);
    // raydium fixed at 100 (no fee, $0.01 network fee), orca at 101 then 100.5: two samples per pair
    const mk = (orcaMid: number, ts: number) => [
      quote('raydium', 100, { feeBps: 0, networkFeeUsd: 0.01, ts }),
      quote('orca', orcaMid, { feeBps: 0, networkFeeUsd: 0.01, ts }),
    ];
    h.push(snapshot(T0, mk(101, T0)));
    h.push(snapshot(T0 + 1_000, mk(100.5, T0 + 1_000)));
    const d = buildDigest({
      chain: 'solana',
      history: h,
      trades: [],
      signal: null,
      window: 10,
      notionalUsd: 1_000,
      rebalanceCostBps: 2,
      minNetBps: 60,
    });
    expect(d.windowSamples).toBe(2);
    expect(d.fromTs).toBe(T0);
    expect(d.toTs).toBe(T0 + 1_000);
    expect(d.pairs).toHaveLength(2); // raydium->orca and orca->raydium
    const up = d.pairs.find((p) => p.buyVenue === 'raydium' && p.sellVenue === 'orca')!;
    expect(up.executionClass).toBe('atomic');
    expect(up.samples).toBe(2);
    expect(up.midSpreadBps.mean).toBeCloseTo(75, 9); // (100 + 50) / 2
    expect(up.midSpreadBps.std).toBeCloseTo(25, 9);
    expect(up.midSpreadBps.max).toBeCloseTo(100, 9);
    expect(up.netBps.max).toBeCloseTo(99.8, 9); // 1 % minus 2 × $0.01 on $1 000
    expect(up.netBps.mean).toBeCloseTo((99.8 + 49.8) / 2, 9);
    expect(up.breakevenBps).toBeCloseTo(0.2, 6); // only the two network fees
    expect(up.positiveNet).toBe(2);
    expect(up.aboveMinNet).toBe(1); // only the 99.8 bps sample clears 60 bps
    const down = d.pairs.find((p) => p.buyVenue === 'orca')!;
    expect(down.positiveNet).toBe(0);
    expect(down.netBps.max).toBeLessThan(0);
    expect(d.hourUtcProfile).toHaveLength(24);
    expect(d.hourUtcProfile[22]).toBe(2); // T0 is 22:13 UTC: both positive-net samples
    expect(d.hourUtcProfile.reduce((a, b) => a + b, 0)).toBe(2);
    expect(d.trades).toEqual({
      total: 0,
      filled: 0,
      reverted: 0,
      failed: 0,
      wins: 0,
      realizedNetUsd: 0,
      recent: [],
    });
    expect(d.signal).toBeNull();
    expect(d.features).not.toContain('lr_pred_bps');
    // the miner may still condition on the hour although the regression no longer takes it as an input
    expect(d.features).toContain('hour_utc');
    expect(d.features).toHaveLength(FEATURE_NAMES.length - 1);
    expect(d.minNetBps).toBe(60);
  });

  it('summarises trades (chain-filtered, most recent listed) and the regression coefficients', () => {
    const h = new History('solana', 2);
    h.push(snapshot(T0, [quote('raydium', 100, { ts: T0 })]));
    const trades: PaperTrade[] = [
      trade(0, 'filled', 2),
      trade(1, 'reverted', -0.02),
      trade(2, 'failed', -0.02),
      trade(3, 'filled', -1, 'binance'),
      { ...trade(4, 'filled', 5), chain: 'ethereum' },
    ];
    const coefficients = { ...emptyFeatureVector(), spread_bps: 1.5 };
    const d = buildDigest({
      chain: 'solana',
      history: h,
      trades,
      signal: { coefficients, intercept: -2, metrics: { n: 10, oosHitRate: 0.6, mae: 3, r2: 0.1 } },
      window: 5,
      notionalUsd: 1_000,
      rebalanceCostBps: 2,
      maxRecentTrades: 2,
    });
    expect(d.pairs).toEqual([]); // a lone quote forms no pair
    expect(d.trades).toMatchObject({ total: 4, filled: 2, reverted: 1, failed: 1, wins: 1 });
    expect(d.trades.realizedNetUsd).toBeCloseTo(0.96, 12);
    expect(d.trades.recent).toHaveLength(2);
    expect(d.trades.recent[1]).toEqual({
      buyVenue: 'raydium',
      sellVenue: 'binance',
      executionClass: 'inventory',
      status: 'filled',
      expectedNetBps: 10,
      realizedNetBps: -10,
      latencyMs: 600,
      hourUtc: 1,
    });
    expect(d.signal?.coefficients.spread_bps).toBe(1.5);
    expect(Object.keys(d.signal?.coefficients ?? {})).toHaveLength(FEATURE_NAMES.length);
    expect(d.signal?.intercept).toBe(-2);
    expect(() =>
      buildDigest({
        chain: 'solana',
        history: h,
        trades: [],
        signal: null,
        window: 0,
        notionalUsd: 1_000,
        rebalanceCostBps: 2,
      }),
    ).toThrow(RangeError);
    expect(() =>
      buildDigest({
        chain: 'solana',
        history: h,
        trades: [],
        signal: null,
        window: 5,
        notionalUsd: 0,
        rebalanceCostBps: 2,
      }),
    ).toThrow(RangeError);
  });

  it('contains no string outside the closed enums, on genuine simulated data for both chains', () => {
    for (const chain of CHAINS) {
      const sim = new MarketSimulator(chain, 11);
      const h = new History(chain, 400);
      for (let i = 0; i < 300; i += 1) {
        const t = sim.tick(T0 + i * 1_000);
        h.push({ chain, ts: t.ts, quotes: t.quotes, networkFee: t.networkFee });
      }
      const session = runSimulatedSession({ chain, seed: 11, ticks: 900, keepSnapshots: false });
      const d = buildDigest({
        chain,
        history: h,
        trades: session.trades,
        signal:
          session.coefficients === null
            ? null
            : { coefficients: session.coefficients, intercept: 0, metrics: session.signal },
        window: 200,
        notionalUsd: 1_000,
        rebalanceCostBps: 2,
      });
      expect(MarketDigestSchema.parse(d)).toEqual(d);
      expect(d.windowSamples).toBe(200);
      expect(d.pairs.length).toBe(7 * 6);
      expect(
        d.pairs.every(
          (p) => p.samples > 0 && Number.isFinite(p.breakevenBps) && p.breakevenBps > 0,
        ),
      ).toBe(true);
      expect(d.trades.total).toBe(session.trades.length);
      expect(d.trades.recent.length).toBeLessThanOrEqual(20);
      const json = JSON.parse(JSON.stringify(d)) as unknown;
      for (const s of strings(json)) {
        expect(ALLOWED_STRINGS.has(s) || SCHEMA_KEYS.has(s), s).toBe(true);
      }
      // determinism: same inputs, same digest
      expect(
        JSON.stringify(
          buildDigest({
            chain,
            history: h,
            trades: session.trades,
            signal: null,
            window: 200,
            notionalUsd: 1_000,
            rebalanceCostBps: 2,
          }),
        ),
      ).toBe(JSON.stringify({ ...d, signal: null }));
    }
  });
});
