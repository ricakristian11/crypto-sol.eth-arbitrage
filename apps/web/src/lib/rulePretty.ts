/**
 * Renders a PatternRule's `when` expression tree as readable text (ARCHITECTURE §3.7). No eval,
 * no JSON dumps: a reader should understand the rule without knowing the DSL.
 */
import type { Expr, PatternRule } from '@arb/core';
import { fmtBps, fmtPct, fmtUsd } from './format.js';

export const FEATURE_LABELS: Readonly<Record<string, string>> = {
  spread_bps: 'spread (bps)',
  net_bps: 'net after fees (bps)',
  spread_z_20: 'spread z-score (20)',
  spread_mean_5: 'spread mean (5)',
  mid_ret_1: 'mid return (1)',
  mid_ret_5: 'mid return (5)',
  vol_20: 'volatility (20)',
  gas_bps: 'network fee (bps)',
  hour_utc: 'hour (UTC)',
  secs_since_last_opp: 'seconds since last opportunity',
  quote_age_ms: 'quote age (ms)',
  lr_pred_bps: 'regression prediction (bps)',
};

export function featureLabel(name: string): string {
  return FEATURE_LABELS[name] ?? name;
}

const OP_TEXT: Readonly<Record<string, string>> = {
  '<': '<',
  '<=': '≤',
  '>': '>',
  '>=': '≥',
};

function fmtValue(v: number): string {
  if (Number.isInteger(v)) return String(v);
  return String(Number(v.toFixed(4)));
}

interface CondLike {
  feature: string;
  op: string;
  value: number;
}

function isCond(expr: Expr): expr is Expr & CondLike {
  return 'feature' in expr;
}

/** One-line form: `spread (bps) > 12 AND (hour (UTC) < 6 OR hour (UTC) ≥ 20)`. */
export function prettyExpr(expr: Expr, depth = 0): string {
  if (isCond(expr)) {
    return `${featureLabel(expr.feature)} ${OP_TEXT[expr.op] ?? expr.op} ${fmtValue(expr.value)}`;
  }
  if ('not' in expr) {
    const inner = expr.not;
    return isCond(inner) ? `NOT (${prettyExpr(inner)})` : `NOT ${prettyExpr(inner, depth + 1)}`;
  }
  const children = 'all' in expr ? expr.all : expr.any;
  const joiner = 'all' in expr ? ' AND ' : ' OR ';
  const body = children.map((c) => prettyExpr(c, depth + 1)).join(joiner);
  if (children.length === 1) return body;
  return depth === 0 ? body : `(${body})`;
}

export interface ExprLine {
  depth: number;
  text: string;
}

/** Indented tree form, one node per line, for the pattern card. */
export function exprLines(expr: Expr, depth = 0): ExprLine[] {
  if (isCond(expr)) return [{ depth, text: prettyExpr(expr) }];
  if ('not' in expr) return [{ depth, text: 'NOT' }, ...exprLines(expr.not, depth + 1)];
  const children = 'all' in expr ? expr.all : expr.any;
  const head = 'all' in expr ? 'ALL of' : 'ANY of';
  return [{ depth, text: head }, ...children.flatMap((c) => exprLines(c, depth + 1))];
}

export function exprTreeText(expr: Expr): string {
  return exprLines(expr)
    .map((l) => `${'  '.repeat(l.depth)}${l.depth > 0 ? '• ' : ''}${l.text}`)
    .join('\n');
}

/** Scope line: `any chain · buy raydium → sell orca` (venues optional). */
export function prettyScope(
  rule: PatternRule,
  label: (venueId: string) => string = (v) => v,
): string {
  const chain = rule.chain === 'any' ? 'any chain' : rule.chain;
  const legs: string[] = [];
  if (rule.buyVenue !== undefined) legs.push(`buy ${label(rule.buyVenue)}`);
  if (rule.sellVenue !== undefined) legs.push(`sell ${label(rule.sellVenue)}`);
  const pair = legs.length === 0 ? 'any venue pair' : legs.join(' → ');
  return `${chain} · ${pair}`;
}

/** Thresholds line: `net ≥ 5.0 bps · notional ≤ $1,000.00 · edge +8.0 bps · confidence 70.0%`. */
export function prettyThresholds(rule: PatternRule): string {
  const edge =
    rule.expectedEdgeBps > 0 ? `+${fmtBps(rule.expectedEdgeBps)}` : fmtBps(rule.expectedEdgeBps);
  return [
    `net ≥ ${fmtBps(rule.minNetBps)}`,
    `notional ≤ ${fmtUsd(rule.maxNotionalUsd)}`,
    `edge ${edge}`,
    `confidence ${fmtPct(rule.confidence)}`,
  ].join(' · ');
}
