import { fnv1a32 } from '../rng.js';
import {
  isCond,
  parsePatternRule,
  type Expr,
  type PatternRule,
  type PatternRuleProposal,
} from './schema.js';

export { fnv1a32 };

/** Stable JSON with sorted object keys (for content hashing). */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function collapse(s: string): string {
  return s.trim().replace(/\s+/g, ' ');
}

function normalizeExpr(expr: Expr): Expr {
  if (isCond(expr)) return { feature: expr.feature, op: expr.op, value: expr.value };
  if ('not' in expr) return { not: normalizeExpr(expr.not) };
  if ('all' in expr) return { all: expr.all.map(normalizeExpr) };
  return { any: expr.any.map(normalizeExpr) };
}

/** Content hash of everything except `id`, as 8 hex chars (FNV-1a 32). */
export function ruleContentHash(rule: PatternRuleProposal | PatternRule): string {
  const {
    name,
    hypothesis,
    chain,
    buyVenue,
    sellVenue,
    when,
    minNetBps,
    maxNotionalUsd,
    expectedEdgeBps,
    confidence,
  } = rule;
  const body = canonicalJson({
    name: collapse(name),
    hypothesis: collapse(hypothesis),
    chain,
    buyVenue: buyVenue?.trim(),
    sellVenue: sellVenue?.trim(),
    when: normalizeExpr(when),
    minNetBps,
    maxNotionalUsd,
    expectedEdgeBps,
    confidence,
  });
  return fnv1a32(body).toString(16).padStart(8, '0');
}

export function stableRuleId(rule: PatternRuleProposal | PatternRule): string {
  return `rule_${ruleContentHash(rule)}`;
}

/**
 * Trims strings, normalises whitespace and assigns the content-derived id (any given id is replaced).
 * The result is re-validated with `PatternRuleSchema`, so a PatternRule cannot exist without passing
 * the depth/size caps (throws ZodError otherwise).
 */
export function normalizeRule(rule: PatternRuleProposal | PatternRule): PatternRule {
  const out: PatternRule = {
    id: stableRuleId(rule),
    name: collapse(rule.name),
    hypothesis: collapse(rule.hypothesis),
    chain: rule.chain,
    when: normalizeExpr(rule.when),
    minNetBps: rule.minNetBps,
    maxNotionalUsd: rule.maxNotionalUsd,
    expectedEdgeBps: rule.expectedEdgeBps,
    confidence: rule.confidence,
  };
  const buy = rule.buyVenue?.trim();
  const sell = rule.sellVenue?.trim();
  if (buy !== undefined && buy !== '') out.buyVenue = buy;
  if (sell !== undefined && sell !== '') out.sellVenue = sell;
  return parsePatternRule(out);
}
