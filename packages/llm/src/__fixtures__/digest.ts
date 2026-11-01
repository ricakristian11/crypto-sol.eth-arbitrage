import { MarketDigestSchema, type MarketDigest, type PairDigest } from '@arb/core';

export const T0 = 1_761_900_000_000; // 2025-10-31T09:20:00Z

function pair(
  buyVenue: string,
  sellVenue: string,
  executionClass: PairDigest['executionClass'],
  spreadMean: number,
  netMean: number,
  samples: number,
): PairDigest {
  return {
    buyVenue,
    sellVenue,
    executionClass,
    samples,
    midSpreadBps: { mean: spreadMean, std: spreadMean / 3, max: spreadMean * 2.5 },
    netBps: { mean: netMean, std: 4.123456789, max: netMean + 12 },
    breakevenBps: spreadMean - netMean,
    positiveNet: Math.round(samples * (netMean > 0 ? 0.6 : 0.2)),
    aboveMinNet: Math.round(samples * (netMean > 0 ? 0.3 : 0.05)),
  };
}

/** Hand-built Solana digest: three pairs, a signal and a few recent trades (validated by core). */
export function fixtureDigest(overrides: Partial<MarketDigest> = {}): MarketDigest {
  const hours = new Array<number>(24).fill(0);
  hours[9] = 12;
  hours[10] = 7;
  hours[14] = 3;
  const digest: MarketDigest = {
    chain: 'solana',
    windowSamples: 600,
    fromTs: T0,
    toTs: T0 + 599_000,
    notionalUsd: 1000,
    minNetBps: 5,
    rebalanceCostBps: 2,
    pairs: [
      pair('binance', 'raydium', 'inventory', 14.25, -3.5, 540),
      pair('orca', 'jupiter', 'atomic', 9.75, 2.123456789, 480),
      pair('raydium', 'orca', 'atomic', 21.5, 6.5, 600),
    ],
    hourUtcProfile: hours,
    trades: {
      total: 5,
      filled: 3,
      reverted: 1,
      failed: 1,
      wins: 2,
      realizedNetUsd: 1.37,
      recent: [
        {
          buyVenue: 'raydium',
          sellVenue: 'orca',
          executionClass: 'atomic',
          status: 'filled',
          expectedNetBps: 8.2,
          realizedNetBps: 6.1,
          latencyMs: 600,
          hourUtc: 9,
        },
        {
          buyVenue: 'binance',
          sellVenue: 'raydium',
          executionClass: 'inventory',
          status: 'failed',
          expectedNetBps: 5.5,
          realizedNetBps: -1.2,
          latencyMs: 600,
          hourUtc: 10,
        },
      ],
    },
    signal: {
      coefficients: {
        spread_bps: 0.31,
        net_bps: 0.52,
        spread_z_20: 0.12,
        spread_mean_5: 0.05,
        mid_ret_1: -0.02,
        mid_ret_5: -0.01,
        vol_20: -0.2,
        gas_bps: -0.4,
        hour_utc: 0.01,
        secs_since_last_opp: -0.03,
        quote_age_ms: -0.1,
        lr_pred_bps: 0,
      },
      intercept: 0.4,
      metrics: { n: 120, oosHitRate: 0.58, mae: 3.1, r2: 0.12 },
    },
    features: [
      'spread_bps',
      'net_bps',
      'spread_z_20',
      'spread_mean_5',
      'mid_ret_1',
      'mid_ret_5',
      'vol_20',
      'gas_bps',
      'hour_utc',
      'secs_since_last_opp',
      'quote_age_ms',
    ],
    ...overrides,
  };
  return MarketDigestSchema.parse(digest);
}
