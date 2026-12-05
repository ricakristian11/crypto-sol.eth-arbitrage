import type { MarketDigest, PairDigest } from '@arb/core';
import { RULE_BOUNDS } from '../prompt.js';
import { validateProposals, type LlmOutput, type LlmPattern } from '../schema.js';
import type { MiningProvider } from '../types.js';
import { zeroUsage } from '../cost.js';

export const MOCK_MODEL_ID = 'mock';

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function bestPair(digest: MarketDigest): PairDigest | undefined {
  return [...digest.pairs].sort((a, b) => {
    if (b.midSpreadBps.mean !== a.midSpreadBps.mean)
      return b.midSpreadBps.mean - a.midSpreadBps.mean;
    const ka = `${a.buyVenue}->${a.sellVenue}`;
    const kb = `${b.buyVenue}->${b.sellVenue}`;
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  })[0];
}

function peakHour(profile: readonly number[]): number {
  let best = 0;
  profile.forEach((count, hour) => {
    if (count > (profile[best] ?? 0)) best = hour;
  });
  return best;
}

const B = RULE_BOUNDS;

/** Deterministic patterns derived from the digest's statistics; pure function of the digest. */
export function mockPatterns(digest: MarketDigest): LlmPattern[] {
  const minNetBps = round2(clamp(digest.minNetBps, B.minNetBps.min, B.minNetBps.max));
  const maxNotionalUsd = round2(
    clamp(digest.notionalUsd, B.maxNotionalUsd.min, B.maxNotionalUsd.max),
  );
  const patterns: LlmPattern[] = [];

  const best = bestPair(digest);
  if (best !== undefined) {
    const hurdle = round2(best.breakevenBps + Math.max(2, best.midSpreadBps.std));
    patterns.push({
      name: `Wide spread ${best.buyVenue} to ${best.sellVenue}`,
      hypothesis: `Mock rule: ${best.buyVenue} to ${best.sellVenue} had the highest mean mid spread (${String(round2(best.midSpreadBps.mean))} bps over ${String(best.samples)} samples, breakeven ${String(round2(best.breakevenBps))} bps); fire only when the spread clears the fee hurdle with a fresh quote.`,
      chain: digest.chain,
      buyVenue: best.buyVenue,
      sellVenue: best.sellVenue,
      when: {
        all: [
          { feature: 'spread_bps', op: '>=', value: hurdle },
          { feature: 'spread_z_20', op: '>=', value: 1 },
          { feature: 'quote_age_ms', op: '<=', value: 2000 },
        ],
      },
      minNetBps,
      maxNotionalUsd,
      expectedEdgeBps: round2(
        clamp(best.netBps.mean, B.expectedEdgeBps.min, B.expectedEdgeBps.max),
      ),
      confidence: round2(clamp(best.positiveNet / Math.max(1, best.samples), 0.05, 0.95)),
    });
  } else {
    patterns.push({
      name: 'Fresh quote with positive net',
      hypothesis:
        'Mock rule: the digest has no venue-pair statistics yet, so trade any pair whose current net clears the threshold on a fresh quote and a non-falling mid.',
      chain: digest.chain,
      buyVenue: null,
      sellVenue: null,
      when: {
        all: [
          { feature: 'net_bps', op: '>=', value: minNetBps },
          { feature: 'quote_age_ms', op: '<=', value: 1500 },
          { feature: 'mid_ret_1', op: '>=', value: 0 },
        ],
      },
      minNetBps,
      maxNotionalUsd,
      expectedEdgeBps: minNetBps,
      confidence: 0.2,
    });
  }

  const hour = peakHour(digest.hourUtcProfile);
  const positiveMeans = digest.pairs.map((p) => p.netBps.mean).filter((m) => m > 0);
  const avgPositive =
    positiveMeans.length === 0
      ? 0
      : positiveMeans.reduce((s, m) => s + m, 0) / positiveMeans.length;
  patterns.push({
    name: `Hour ${String(hour)} UTC window`,
    hypothesis: `Mock rule: UTC hour ${String(hour)} had the most positive-net observations in the window (${String(digest.hourUtcProfile[hour] ?? 0)}); trade any pair in that hour when the spread is above its recent mean.`,
    chain: digest.chain,
    buyVenue: null,
    sellVenue: null,
    when: {
      all: [
        { feature: 'hour_utc', op: '>=', value: hour },
        { feature: 'hour_utc', op: '<', value: hour + 1 },
        { feature: 'net_bps', op: '>=', value: minNetBps },
        { feature: 'spread_z_20', op: '>=', value: 0.5 },
      ],
    },
    minNetBps,
    maxNotionalUsd,
    expectedEdgeBps: round2(clamp(avgPositive, B.expectedEdgeBps.min, B.expectedEdgeBps.max)),
    confidence: 0.4,
  });

  if (digest.signal !== null) {
    const breakevens = digest.pairs.map((p) => p.breakevenBps);
    const avgBreakeven =
      breakevens.length === 0 ? 10 : breakevens.reduce((s, b) => s + b, 0) / breakevens.length;
    patterns.push({
      name: 'Regression-confirmed opportunity',
      hypothesis: `Mock rule: the ridge signal (OOS hit rate ${String(round2(digest.signal.metrics.oosHitRate))} on ${String(digest.signal.metrics.n)} samples) predicts positive net; require its prediction to exceed half the threshold and cheap network fees.`,
      chain: digest.chain,
      buyVenue: null,
      sellVenue: null,
      when: {
        any: [
          {
            all: [
              { feature: 'lr_pred_bps', op: '>=', value: round2(Math.max(1, minNetBps / 2)) },
              { feature: 'gas_bps', op: '<=', value: round2(Math.max(1, avgBreakeven)) },
            ],
          },
          { not: { feature: 'lr_pred_bps', op: '<', value: round2(minNetBps) } },
        ],
      },
      minNetBps,
      maxNotionalUsd,
      expectedEdgeBps: round2(clamp(minNetBps, B.expectedEdgeBps.min, B.expectedEdgeBps.max)),
      confidence: round2(clamp(digest.signal.metrics.oosHitRate, 0.05, 0.95)),
    });
  }
  return patterns;
}

export function mockOutput(digest: MarketDigest): LlmOutput {
  const patterns = mockPatterns(digest);
  return {
    patterns,
    notes: `Mock provider: ${String(patterns.length)} deterministic rules derived from ${String(digest.pairs.length)} venue pairs over ${String(digest.windowSamples)} samples; no model was called.`,
  };
}

/** `LLM_PROVIDER=mock`: schema-valid rules from the digest, zero cost, no network. */
export function createMockProvider(): MiningProvider {
  return {
    name: 'mock',
    mine(request) {
      const output = mockOutput(request.digest);
      const { rules, rejected } = validateProposals(output, request.digest.chain);
      return Promise.resolve({
        rules,
        rejected,
        model: MOCK_MODEL_ID,
        usage: zeroUsage(),
        costUsd: 0,
        notes: output.notes,
        servedByFallback: false,
        refused: null,
      });
    },
  };
}
