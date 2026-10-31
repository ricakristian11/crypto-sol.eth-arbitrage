import { describe, expect, it } from 'vitest';
import { opportunity, quote } from './__fixtures__/market.js';
import { emptyFeatureVector } from './features/names.js';
import type { PatternRule } from './rules/schema.js';
import { gate, type GateContext } from './strategy.js';

const opp = opportunity(quote('binance', 100, { feeBps: 0 }), quote('orca', 100.2, { feeBps: 0 }));
const features = { ...emptyFeatureVector(), spread_bps: 20, net_bps: opp.netBps };
const matching: PatternRule = {
  id: 'rule_match',
  name: 'm',
  hypothesis: '',
  chain: 'any',
  when: { feature: 'spread_bps', op: '>', value: 10 },
  minNetBps: 0,
  maxNotionalUsd: 10_000,
  expectedEdgeBps: 1,
  confidence: 0.5,
};
const nonMatching: PatternRule = {
  ...matching,
  id: 'rule_miss',
  when: { feature: 'spread_bps', op: '>', value: 100 },
};
const base: GateContext = {
  mode: 'lr',
  lrPredBps: 5,
  lrThresholdBps: 2,
  activeRules: [matching, nonMatching],
};

describe('gate', () => {
  it('mode lr: passes only on the regression prediction and ignores rules', () => {
    const pass = gate(opp, features, base);
    expect(pass).toEqual({
      pass: true,
      mode: 'lr',
      lrPredBps: 5,
      matchedRuleIds: [],
      reasons: ['lr: pred 5.00 bps > threshold 2.00'],
    });
    expect(gate(opp, features, { ...base, lrPredBps: 2 }).pass).toBe(false);
    expect(gate(opp, features, { ...base, lrPredBps: 2.01 }).pass).toBe(true);
    const noModel = gate(opp, features, { ...base, lrPredBps: null });
    expect(noModel.pass).toBe(false);
    expect(noModel.reasons).toEqual(['lr: no model yet']);
    expect(noModel.matchedRuleIds).toEqual([]);
  });

  it('mode lr-or-rules: either leg is enough', () => {
    const lrOnly = gate(opp, features, {
      ...base,
      mode: 'lr-or-rules',
      activeRules: [nonMatching],
    });
    expect(lrOnly.pass).toBe(true);
    expect(lrOnly.reasons).toEqual([
      'lr: pred 5.00 bps > threshold 2.00',
      'rules: none of 1 matched',
    ]);
    const rulesOnly = gate(opp, features, { ...base, mode: 'lr-or-rules', lrPredBps: null });
    expect(rulesOnly.pass).toBe(true);
    expect(rulesOnly.matchedRuleIds).toEqual(['rule_match']);
    expect(rulesOnly.reasons).toEqual(['lr: no model yet', 'rules: matched rule_match']);
    expect(
      gate(opp, features, {
        ...base,
        mode: 'lr-or-rules',
        lrPredBps: 0,
        activeRules: [nonMatching],
      }).pass,
    ).toBe(false);
    expect(
      gate(opp, features, { ...base, mode: 'lr-or-rules', lrPredBps: 0, activeRules: [] }).pass,
    ).toBe(false);
  });

  it('mode lr-and-rules: both legs are required', () => {
    expect(gate(opp, features, { ...base, mode: 'lr-and-rules' }).pass).toBe(true);
    expect(gate(opp, features, { ...base, mode: 'lr-and-rules', lrPredBps: 1 }).pass).toBe(false);
    expect(
      gate(opp, features, { ...base, mode: 'lr-and-rules', activeRules: [nonMatching] }).pass,
    ).toBe(false);
    expect(gate(opp, features, { ...base, mode: 'lr-and-rules', activeRules: [] }).pass).toBe(
      false,
    );
  });

  it('applies the rule scope (chain, venues, minNetBps, notional) from the opportunity', () => {
    const ctx: GateContext = { ...base, mode: 'lr-or-rules', lrPredBps: null };
    expect(
      gate(opp, features, { ...ctx, activeRules: [{ ...matching, chain: 'ethereum' }] }).pass,
    ).toBe(false);
    expect(
      gate(opp, features, {
        ...ctx,
        activeRules: [{ ...matching, buyVenue: 'binance', sellVenue: 'orca' }],
      }).pass,
    ).toBe(true);
    expect(
      gate(opp, features, { ...ctx, activeRules: [{ ...matching, sellVenue: 'raydium' }] }).pass,
    ).toBe(false);
    expect(
      gate(opp, features, { ...ctx, activeRules: [{ ...matching, minNetBps: opp.netBps + 1 }] })
        .pass,
    ).toBe(false);
    expect(
      gate(opp, features, {
        ...ctx,
        activeRules: [{ ...matching, maxNotionalUsd: opp.notionalUsd - 1 }],
      }).pass,
    ).toBe(false);
  });
});
