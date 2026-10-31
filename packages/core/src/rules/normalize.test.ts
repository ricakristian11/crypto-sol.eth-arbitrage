import { describe, expect, it } from 'vitest';
import { ZodError } from 'zod';
import { canonicalJson, normalizeRule, ruleContentHash, stableRuleId } from './normalize.js';
import type { PatternRule, PatternRuleProposal } from './schema.js';

const proposal: PatternRuleProposal = {
  name: 'Wide  spread',
  hypothesis: ' spreads   persist ',
  chain: 'solana',
  buyVenue: ' binance ',
  when: {
    all: [
      { feature: 'spread_bps', op: '>', value: 20 },
      { not: { feature: 'vol_20', op: '>=', value: 5 } },
    ],
  },
  minNetBps: 5,
  maxNotionalUsd: 1_000,
  expectedEdgeBps: 3,
  confidence: 0.5,
};

describe('canonicalJson', () => {
  it('sorts keys, drops undefined and keeps array order', () => {
    expect(canonicalJson({ b: 1, a: [3, { z: 1, y: undefined }], c: undefined })).toBe(
      '{"a":[3,{"z":1}],"b":1}',
    );
    expect(canonicalJson('x')).toBe('"x"');
    expect(canonicalJson(null)).toBe('null');
    expect(canonicalJson(undefined)).toBe('null');
  });
});

describe('stable rule ids', () => {
  it('is a content hash independent of whitespace, key order and any given id', () => {
    const id = stableRuleId(proposal);
    expect(id).toMatch(/^rule_[0-9a-f]{8}$/);
    expect(ruleContentHash(proposal)).toBe(id.slice(5));
    const reordered = JSON.parse(canonicalJson(proposal)) as PatternRuleProposal;
    expect(stableRuleId(reordered)).toBe(id);
    expect(
      stableRuleId({
        ...proposal,
        name: 'wide spread'.replace('w', 'W'),
        hypothesis: 'spreads persist',
        buyVenue: 'binance',
      }),
    ).toBe(id);
    const withId: PatternRule = { ...proposal, id: 'something-else' };
    expect(stableRuleId(withId)).toBe(id);
    expect(stableRuleId({ ...proposal, minNetBps: 6 })).not.toBe(id);
    expect(
      stableRuleId({ ...proposal, when: { feature: 'spread_bps', op: '>', value: 20 } }),
    ).not.toBe(id);
    expect(stableRuleId({ ...proposal, sellVenue: 'orca' })).not.toBe(id);
  });

  it('normalizeRule trims, collapses whitespace, drops empty venues and is idempotent', () => {
    const rule = normalizeRule(proposal);
    expect(rule).toEqual({
      id: stableRuleId(proposal),
      name: 'Wide spread',
      hypothesis: 'spreads persist',
      chain: 'solana',
      buyVenue: 'binance',
      when: proposal.when,
      minNetBps: 5,
      maxNotionalUsd: 1_000,
      expectedEdgeBps: 3,
      confidence: 0.5,
    });
    expect(rule).not.toHaveProperty('sellVenue');
    expect(normalizeRule(rule)).toEqual(rule);
    expect(normalizeRule({ ...proposal, sellVenue: '   ' })).not.toHaveProperty('sellVenue');
    expect(normalizeRule({ ...proposal, id: 'x' }).id).toBe(rule.id);
  });

  it('normalizeRule re-validates: an over-deep or over-wide rule can never become a PatternRule', () => {
    let deep: PatternRuleProposal['when'] = { feature: 'spread_bps', op: '>', value: 1 };
    for (let i = 0; i < 4; i += 1) deep = { not: deep };
    expect(() => normalizeRule({ ...proposal, when: deep })).toThrow(ZodError);
    const nine = {
      all: Array.from({ length: 9 }, () => ({
        feature: 'vol_20' as const,
        op: '<' as const,
        value: 1,
      })),
    };
    expect(() => normalizeRule({ ...proposal, when: nine })).toThrow(ZodError);
    expect(() => normalizeRule({ ...proposal, name: '   ' })).toThrow(ZodError);
  });
});
