import type { FeatureVector } from './features/names.js';
import { evaluateRule } from './rules/evaluate.js';
import type { PatternRule } from './rules/schema.js';
import type { GateDecision, GateMode, Opportunity } from './types.js';

export interface GateContext {
  mode: GateMode;
  lrPredBps: number | null;
  lrThresholdBps: number;
  activeRules: readonly PatternRule[];
}

/**
 * Strategy gate (ARCHITECTURE §5): prod uses `lr` only; dev/beta may OR/AND active LLM rules.
 * A missing model never passes the regression leg (reported in `reasons`).
 */
export function gate(opp: Opportunity, features: FeatureVector, ctx: GateContext): GateDecision {
  const reasons: string[] = [];
  const lrPass = ctx.lrPredBps !== null && ctx.lrPredBps > ctx.lrThresholdBps;
  if (ctx.lrPredBps === null) reasons.push('lr: no model yet');
  else {
    reasons.push(
      `lr: pred ${ctx.lrPredBps.toFixed(2)} bps ${lrPass ? '>' : '<='} threshold ${ctx.lrThresholdBps.toFixed(2)}`,
    );
  }

  const matchedRuleIds: string[] = [];
  if (ctx.mode !== 'lr') {
    for (const rule of ctx.activeRules) {
      const matched = evaluateRule(rule, features, {
        chain: opp.chain,
        buyVenue: opp.buyVenue,
        sellVenue: opp.sellVenue,
        netBps: opp.netBps,
        notionalUsd: opp.notionalUsd,
      });
      if (matched) matchedRuleIds.push(rule.id);
    }
    reasons.push(
      matchedRuleIds.length === 0
        ? `rules: none of ${String(ctx.activeRules.length)} matched`
        : `rules: matched ${matchedRuleIds.join(', ')}`,
    );
  }

  let pass: boolean;
  switch (ctx.mode) {
    case 'lr':
      pass = lrPass;
      break;
    case 'lr-or-rules':
      pass = lrPass || matchedRuleIds.length > 0;
      break;
    case 'lr-and-rules':
      pass = lrPass && matchedRuleIds.length > 0;
      break;
  }
  return { pass, mode: ctx.mode, lrPredBps: ctx.lrPredBps, matchedRuleIds, reasons };
}
