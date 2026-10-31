import type { FeatureVector } from '../features/names.js';
import type { Chain } from '../types.js';
import { isCond, type Cond, type Expr, type PatternRule } from './schema.js';

export interface RuleContext {
  chain: Chain;
  buyVenue: string;
  sellVenue: string;
  netBps: number;
  /** When given, rules with a smaller `maxNotionalUsd` do not match. */
  notionalUsd?: number;
}

function evalCond(cond: Cond, features: FeatureVector): boolean {
  const v = features[cond.feature];
  if (!Number.isFinite(v)) return false;
  switch (cond.op) {
    case '<':
      return v < cond.value;
    case '<=':
      return v <= cond.value;
    case '>':
      return v > cond.value;
    case '>=':
      return v >= cond.value;
  }
}

/** Pure boolean evaluation of a rule expression; no eval, no code generation. */
export function evaluateExpr(expr: Expr, features: FeatureVector): boolean {
  if (isCond(expr)) return evalCond(expr, features);
  if ('not' in expr) return !evaluateExpr(expr.not, features);
  if ('all' in expr) return expr.all.every((e) => evaluateExpr(e, features));
  return expr.any.some((e) => evaluateExpr(e, features));
}

/** Rule scope (chain, venues, minNetBps, maxNotionalUsd) and its `when` expression. */
export function evaluateRule(
  rule: PatternRule,
  features: FeatureVector,
  ctx: RuleContext,
): boolean {
  if (rule.chain !== 'any' && rule.chain !== ctx.chain) return false;
  if (rule.buyVenue !== undefined && rule.buyVenue !== ctx.buyVenue) return false;
  if (rule.sellVenue !== undefined && rule.sellVenue !== ctx.sellVenue) return false;
  if (ctx.netBps < rule.minNetBps) return false;
  if (ctx.notionalUsd !== undefined && ctx.notionalUsd > rule.maxNotionalUsd) return false;
  return evaluateExpr(rule.when, features);
}
