import { PatternRuleSchema, evaluateRule, emptyFeatureVector } from '@arb/core';
import { describe, expect, it } from 'vitest';
import { fixtureDigest } from '../__fixtures__/digest.js';
import { getModel } from '../models.js';
import { createMockProvider, mockPatterns } from './mock.js';

const model = getModel('claude-opus-5-5');

describe('mock provider', () => {
  it('is deterministic, costs nothing and produces schema-valid rules from the digest', async () => {
    const provider = createMockProvider();
    const a = await provider.mine({ model, digest: fixtureDigest(), effort: 'high' });
    const b = await provider.mine({ model, digest: fixtureDigest(), effort: 'low' });
    expect(a).toEqual(b);
    expect(provider.name).toBe('mock');
    expect(a.model).toBe('mock');
    expect(a.costUsd).toBe(0);
    expect(a.usage).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
    });
    expect(a.refused).toBeNull();
    expect(a.servedByFallback).toBe(false);
    expect(a.rejected).toEqual([]);
    expect(a.rules).toHaveLength(3);
    for (const rule of a.rules) expect(PatternRuleSchema.safeParse(rule).success).toBe(true);
    expect(a.notes).toMatch(/Mock provider: 3 deterministic rules/);
  });

  it('derives the first rule from the pair with the highest mean spread', () => {
    const [wide, hour, lr] = mockPatterns(fixtureDigest());
    expect(wide).toMatchObject({
      name: 'Wide spread raydium to orca',
      chain: 'solana',
      buyVenue: 'raydium',
      sellVenue: 'orca',
      minNetBps: 5,
      maxNotionalUsd: 1000,
      expectedEdgeBps: 6.5,
    });
    // breakeven 15 + max(2, std 7.1667) = 22.17
    expect(wide?.when).toEqual({
      all: [
        { feature: 'spread_bps', op: '>=', value: 22.17 },
        { feature: 'spread_z_20', op: '>=', value: 1 },
        { feature: 'quote_age_ms', op: '<=', value: 2000 },
      ],
    });
    expect(wide?.confidence).toBe(0.6);
    expect(hour?.name).toBe('Hour 9 UTC window');
    expect(hour?.buyVenue).toBeNull();
    expect(lr?.name).toBe('Regression-confirmed opportunity');
    expect(lr?.confidence).toBe(0.58);
  });

  it('still returns two rules for an empty digest without a signal', async () => {
    const digest = fixtureDigest({
      pairs: [],
      signal: null,
      hourUtcProfile: new Array<number>(24).fill(0),
    });
    const result = await createMockProvider().mine({ model, digest, effort: 'high' });
    expect(result.rules).toHaveLength(2);
    expect(result.rejected).toEqual([]);
    expect(result.rules.map((r) => r.name)).toEqual([
      'Fresh quote with positive net',
      'Hour 0 UTC window',
    ]);
  });

  it('produces rules the evaluator can run', async () => {
    const result = await createMockProvider().mine({
      model,
      digest: fixtureDigest(),
      effort: 'high',
    });
    const wide = result.rules[0];
    expect(wide).toBeDefined();
    if (wide === undefined) return;
    const features = { ...emptyFeatureVector(), spread_bps: 30, spread_z_20: 2, quote_age_ms: 100 };
    const ctx = { chain: 'solana' as const, buyVenue: 'raydium', sellVenue: 'orca', netBps: 8 };
    expect(evaluateRule(wide, features, ctx)).toBe(true);
    expect(evaluateRule(wide, { ...features, spread_bps: 10 }, ctx)).toBe(false);
    expect(evaluateRule(wide, features, { ...ctx, buyVenue: 'orca', sellVenue: 'raydium' })).toBe(
      false,
    );
  });
});
