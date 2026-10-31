import { describe, expect, it } from 'vitest';
import {
  PatternRuleProposalSchema,
  RULE_LIMITS,
  countConditions,
  exprDepth,
  isCond,
  parsePatternRule,
  safeParsePatternRule,
  type Cond,
  type Expr,
  type PatternRule,
} from './schema.js';

const cond = (feature = 'spread_bps', value = 10): Cond => ({
  feature: feature as Cond['feature'],
  op: '>',
  value,
});

const base: PatternRule = {
  id: 'rule_1',
  name: 'wide spread',
  hypothesis: 'wide spreads with low vol persist',
  chain: 'solana',
  when: { all: [cond('spread_bps', 20), cond('vol_20', 5)] },
  minNetBps: 5,
  maxNotionalUsd: 1_000,
  expectedEdgeBps: 4,
  confidence: 0.6,
};

function nest(depth: number): Expr {
  let e: Expr = cond();
  for (let i = 0; i < depth; i += 1) e = { not: e };
  return e;
}

describe('PatternRuleSchema', () => {
  it('accepts a valid rule and the optional venue scope', () => {
    expect(parsePatternRule(base)).toEqual(base);
    const scoped = parsePatternRule({
      ...base,
      buyVenue: 'binance',
      sellVenue: 'orca',
      chain: 'any',
    });
    expect(scoped).toMatchObject({ buyVenue: 'binance', sellVenue: 'orca', chain: 'any' });
    expect(parsePatternRule({ ...base, when: { any: [cond(), { not: cond() }] } })).toBeTruthy();
    expect(safeParsePatternRule(base).success).toBe(true);
  });

  it('rejects unknown features, bad operators and non-finite values', () => {
    expect(
      safeParsePatternRule({ ...base, when: { feature: 'rsi_14', op: '>', value: 1 } }).success,
    ).toBe(false);
    expect(
      safeParsePatternRule({ ...base, when: { feature: 'spread_bps', op: '==', value: 1 } })
        .success,
    ).toBe(false);
    expect(
      safeParsePatternRule({ ...base, when: { feature: 'spread_bps', op: '>', value: Number.NaN } })
        .success,
    ).toBe(false);
    expect(
      safeParsePatternRule({ ...base, when: { feature: 'spread_bps', op: '>', value: '1' } })
        .success,
    ).toBe(false);
    expect(safeParsePatternRule({ ...base, when: { all: [] } }).success).toBe(false);
    expect(safeParsePatternRule({ ...base, when: { maybe: [cond()] } }).success).toBe(false);
    expect(safeParsePatternRule({ ...base, chain: 'bitcoin' }).success).toBe(false);
  });

  it('enforces depth ≤ 3 and ≤ 8 conditions', () => {
    expect(RULE_LIMITS.maxDepth).toBe(3);
    expect(RULE_LIMITS.maxConditions).toBe(8);
    expect(exprDepth(cond())).toBe(0);
    expect(exprDepth(nest(3))).toBe(3);
    expect(exprDepth({ all: [cond(), { any: [cond(), { not: cond() }] }] })).toBe(3);
    expect(safeParsePatternRule({ ...base, when: nest(3) }).success).toBe(true);
    const tooDeep = safeParsePatternRule({ ...base, when: nest(4) });
    expect(tooDeep.success).toBe(false);
    if (!tooDeep.success) expect(JSON.stringify(tooDeep.error.issues)).toMatch(/depth 4 exceeds 3/);
    const eight: Expr = { all: Array.from({ length: 8 }, (_, i) => cond('spread_bps', i)) };
    const nine: Expr = {
      all: [
        { any: Array.from({ length: 5 }, (_, i) => cond('vol_20', i)) },
        ...Array.from({ length: 4 }, (_, i) => cond('gas_bps', i)),
      ],
    };
    expect(countConditions(eight)).toBe(8);
    expect(countConditions(nine)).toBe(9);
    expect(countConditions({ not: cond() })).toBe(1);
    expect(safeParsePatternRule({ ...base, when: eight }).success).toBe(true);
    const tooMany = safeParsePatternRule({ ...base, when: nine });
    expect(tooMany.success).toBe(false);
    if (!tooMany.success)
      expect(JSON.stringify(tooMany.error.issues)).toMatch(/9 conditions exceed 8/);
    // branching above maxBranching is rejected by the array schema itself
    const wide: Expr = { any: Array.from({ length: RULE_LIMITS.maxBranching + 1 }, () => cond()) };
    expect(safeParsePatternRule({ ...base, when: wide }).success).toBe(false);
  });

  it('bounds the numeric and string fields', () => {
    expect(safeParsePatternRule({ ...base, minNetBps: -1 }).success).toBe(false);
    expect(safeParsePatternRule({ ...base, minNetBps: 501 }).success).toBe(false);
    expect(safeParsePatternRule({ ...base, maxNotionalUsd: 0 }).success).toBe(false);
    expect(safeParsePatternRule({ ...base, maxNotionalUsd: 1_000_001 }).success).toBe(false);
    expect(safeParsePatternRule({ ...base, expectedEdgeBps: 1_001 }).success).toBe(false);
    expect(safeParsePatternRule({ ...base, confidence: 1.01 }).success).toBe(false);
    expect(safeParsePatternRule({ ...base, confidence: -0.1 }).success).toBe(false);
    expect(safeParsePatternRule({ ...base, name: '' }).success).toBe(false);
    expect(
      safeParsePatternRule({ ...base, name: 'x'.repeat(RULE_LIMITS.maxNameChars + 1) }).success,
    ).toBe(false);
    expect(
      safeParsePatternRule({ ...base, hypothesis: 'x'.repeat(RULE_LIMITS.maxHypothesisChars + 1) })
        .success,
    ).toBe(false);
    expect(safeParsePatternRule({ ...base, id: '' }).success).toBe(false);
    expect(
      safeParsePatternRule({ ...base, buyVenue: 'x'.repeat(RULE_LIMITS.maxVenueChars + 1) })
        .success,
    ).toBe(false);
    expect(safeParsePatternRule({ ...base, hypothesis: '' }).success).toBe(true);
    expect(parsePatternRule({ ...base, name: '  padded  ' }).name).toBe('padded');
    expect(() => parsePatternRule({})).toThrow();
  });

  it('proposals have no id and share the same caps', () => {
    const { id: _id, ...proposal } = base;
    expect(PatternRuleProposalSchema.safeParse(proposal).success).toBe(true);
    const deep = PatternRuleProposalSchema.safeParse({ ...proposal, when: nest(4) });
    expect(deep.success).toBe(false);
    if (!deep.success) expect(JSON.stringify(deep.error.issues)).toMatch(/depth 4 exceeds 3/);
    const nine: Expr = {
      all: [
        { any: Array.from({ length: 5 }, (_, i) => cond('vol_20', i)) },
        ...Array.from({ length: 4 }, (_, i) => cond('gas_bps', i)),
      ],
    };
    expect(PatternRuleProposalSchema.safeParse({ ...proposal, when: nine }).success).toBe(false);
    expect(
      PatternRuleProposalSchema.safeParse({
        ...proposal,
        when: { feature: 'nope', op: '>', value: 1 },
      }).success,
    ).toBe(false);
    expect(PatternRuleProposalSchema.safeParse({ ...proposal, when: nest(3) }).success).toBe(true);
    expect(isCond(cond())).toBe(true);
    expect(isCond({ not: cond() })).toBe(false);
  });

  it('rejects absurdly deep or wide expressions without recursing into them (no stack overflow)', () => {
    for (const depth of [5, 1_000, 50_000]) {
      const raw = JSON.parse(
        `${'{"not":'.repeat(depth)}{"feature":"spread_bps","op":">","value":1}${'}'.repeat(depth)}`,
      ) as unknown;
      const rule = safeParsePatternRule({ ...base, when: raw });
      expect(rule.success).toBe(false);
      const proposal = PatternRuleProposalSchema.safeParse({ ...base, when: raw });
      expect(proposal.success).toBe(false);
    }
    // a bushy tree just inside the structural bound still fails the condition cap, not the stack
    const bushy = (d: number): unknown =>
      d === 0
        ? cond()
        : { all: Array.from({ length: RULE_LIMITS.maxBranching }, () => bushy(d - 1)) };
    const wide = safeParsePatternRule({ ...base, when: bushy(3) }); // 8³ = 512 conditions
    expect(wide.success).toBe(false);
    if (!wide.success) expect(JSON.stringify(wide.error.issues)).toMatch(/512 conditions exceed 8/);
    expect(safeParsePatternRule({ ...base, when: bushy(4) }).success).toBe(false);
  });
});
