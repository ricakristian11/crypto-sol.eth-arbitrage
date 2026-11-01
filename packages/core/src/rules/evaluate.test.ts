import { describe, expect, it } from 'vitest';
import { RuleTooDeepError } from '../errors.js';
import { emptyFeatureVector } from '../features/names.js';
import { evaluateExpr, evaluateRule, type RuleContext } from './evaluate.js';
import { RULE_LIMITS, type Cond, type Expr, type PatternRule } from './schema.js';

const f = { ...emptyFeatureVector(), spread_bps: 10, vol_20: 2, net_bps: 6 };
const gt = (feature: Cond['feature'], value: number): Cond => ({ feature, op: '>', value });

describe('evaluateExpr', () => {
  it('implements the four comparison operators with exact boundaries', () => {
    expect(evaluateExpr({ feature: 'spread_bps', op: '<', value: 10 }, f)).toBe(false);
    expect(evaluateExpr({ feature: 'spread_bps', op: '<=', value: 10 }, f)).toBe(true);
    expect(evaluateExpr({ feature: 'spread_bps', op: '>', value: 10 }, f)).toBe(false);
    expect(evaluateExpr({ feature: 'spread_bps', op: '>=', value: 10 }, f)).toBe(true);
    expect(evaluateExpr({ feature: 'spread_bps', op: '<', value: 10.5 }, f)).toBe(true);
    expect(evaluateExpr({ feature: 'spread_bps', op: '>', value: 9.5 }, f)).toBe(true);
  });

  it('combines with all / any / not', () => {
    expect(evaluateExpr({ all: [gt('spread_bps', 5), gt('vol_20', 1)] }, f)).toBe(true);
    expect(evaluateExpr({ all: [gt('spread_bps', 5), gt('vol_20', 3)] }, f)).toBe(false);
    expect(evaluateExpr({ any: [gt('spread_bps', 50), gt('vol_20', 1)] }, f)).toBe(true);
    expect(evaluateExpr({ any: [gt('spread_bps', 50), gt('vol_20', 3)] }, f)).toBe(false);
    expect(evaluateExpr({ not: gt('spread_bps', 50) }, f)).toBe(true);
    // Depth 3 (the cap): not → all → any → condition.
    expect(
      evaluateExpr(
        {
          not: {
            all: [
              gt('spread_bps', 5),
              { any: [gt('vol_20', 3), { feature: 'net_bps', op: '<', value: 100 }] },
            ],
          },
        },
        f,
      ),
    ).toBe(false);
  });

  it('treats a non-finite feature as a failed condition', () => {
    const nan = { ...f, spread_bps: Number.NaN };
    expect(evaluateExpr(gt('spread_bps', -1e9), nan)).toBe(false);
    expect(evaluateExpr({ feature: 'spread_bps', op: '<', value: 1e9 }, nan)).toBe(false);
  });

  /** `not` nested `levels` times around a condition (built iteratively: no recursion in the test). */
  const nots = (levels: number): Expr => {
    let expr: Expr = gt('spread_bps', 5);
    for (let i = 0; i < levels; i += 1) expr = { not: expr };
    return expr;
  };

  it('evaluates an expression at exactly the depth cap', () => {
    const { maxDepth } = RULE_LIMITS;
    expect(evaluateExpr(nots(maxDepth), f)).toBe(maxDepth % 2 === 0);
    expect(evaluateExpr({ all: [{ any: [{ not: gt('vol_20', 3) }] }] }, f)).toBe(true);
  });

  it('refuses a deeper expression with RuleTooDeepError even when called directly', () => {
    const { maxDepth } = RULE_LIMITS;
    expect(() => evaluateExpr(nots(maxDepth + 1), f)).toThrow(RuleTooDeepError);
    expect(() => evaluateExpr(nots(maxDepth + 1), f)).toThrow(
      `rule expression depth ${String(maxDepth + 1)} exceeds ${String(maxDepth)}`,
    );
    const compound: Expr = { all: [{ any: [{ all: [{ not: gt('vol_20', 3) }] }] }] };
    expect(() => evaluateExpr(compound, f)).toThrow(RuleTooDeepError);
  });

  it('bounds the recursion: a 100 000-level chain is a RuleTooDeepError, not a stack overflow', () => {
    expect(() => evaluateExpr(nots(100_000), f)).toThrow(RuleTooDeepError);
  });
});

describe('evaluateRule', () => {
  const rule: PatternRule = {
    id: 'r',
    name: 'r',
    hypothesis: '',
    chain: 'solana',
    when: gt('spread_bps', 5),
    minNetBps: 5,
    maxNotionalUsd: 2_000,
    expectedEdgeBps: 1,
    confidence: 0.5,
  };
  const ctx: RuleContext = {
    chain: 'solana',
    buyVenue: 'binance',
    sellVenue: 'orca',
    netBps: 6,
    notionalUsd: 1_000,
  };

  it('applies chain, venue, minNetBps and maxNotionalUsd scope before the expression', () => {
    expect(evaluateRule(rule, f, ctx)).toBe(true);
    expect(evaluateRule({ ...rule, chain: 'any' }, f, ctx)).toBe(true);
    expect(evaluateRule({ ...rule, chain: 'ethereum' }, f, ctx)).toBe(false);
    expect(evaluateRule({ ...rule, buyVenue: 'binance' }, f, ctx)).toBe(true);
    expect(evaluateRule({ ...rule, buyVenue: 'kraken' }, f, ctx)).toBe(false);
    expect(evaluateRule({ ...rule, sellVenue: 'orca' }, f, ctx)).toBe(true);
    expect(evaluateRule({ ...rule, sellVenue: 'raydium' }, f, ctx)).toBe(false);
    expect(evaluateRule(rule, f, { ...ctx, netBps: 4.9 })).toBe(false);
    expect(evaluateRule(rule, f, { ...ctx, netBps: 5 })).toBe(true);
    expect(evaluateRule(rule, f, { ...ctx, notionalUsd: 2_001 })).toBe(false);
    expect(evaluateRule(rule, f, { ...ctx, notionalUsd: undefined })).toBe(true);
    expect(evaluateRule({ ...rule, when: gt('spread_bps', 50) }, f, ctx)).toBe(false);
  });

  it('propagates the depth cap of the evaluator', () => {
    const deep: Expr = { not: { not: { not: { not: gt('spread_bps', 5) } } } };
    expect(() => evaluateRule({ ...rule, when: deep }, f, ctx)).toThrow(RuleTooDeepError);
  });
});
