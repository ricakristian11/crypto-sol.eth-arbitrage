import { describe, expect, it } from 'vitest';
import type { Expr, PatternRule } from '@arb/core';
import { PatternWireSchema } from '@arb/core/wire';
import { PATTERN } from '../__fixtures__/wire.js';
import {
  exprLines,
  exprTreeText,
  featureLabel,
  prettyExpr,
  prettyScope,
  prettyThresholds,
} from './rulePretty.js';

const rule: PatternRule = PatternWireSchema.parse({
  ...PATTERN,
  rule: {
    id: 'rule-abc',
    name: 'Wide spread off-hours',
    hypothesis: 'Dislocations widen off-hours.',
    chain: 'solana',
    buyVenue: 'raydium',
    sellVenue: 'orca',
    when: {
      all: [
        { feature: 'spread_bps', op: '>', value: 12 },
        {
          any: [
            { feature: 'hour_utc', op: '<', value: 6 },
            { feature: 'hour_utc', op: '>=', value: 20 },
          ],
        },
        { not: { feature: 'quote_age_ms', op: '>', value: 1500.5 } },
      ],
    },
    minNetBps: 5,
    maxNotionalUsd: 1000,
    expectedEdgeBps: 8,
    confidence: 0.7,
  },
}).rule;

describe('prettyExpr', () => {
  it('renders a bare condition with a readable feature label and operator', () => {
    const cond: Expr = { feature: 'spread_bps', op: '>=', value: 3 };
    expect(prettyExpr(cond)).toBe('spread (bps) ≥ 3');
    expect(featureLabel('lr_pred_bps')).toBe('regression prediction (bps)');
    expect(featureLabel('unknown_feature')).toBe('unknown_feature');
  });
  it('renders nested all/any/not with parentheses only where needed', () => {
    expect(prettyExpr(rule.when)).toBe(
      'spread (bps) > 12 AND (hour (UTC) < 6 OR hour (UTC) ≥ 20) AND NOT (quote age (ms) > 1500.5)',
    );
  });
  it('collapses single-child groups', () => {
    expect(prettyExpr({ all: [{ feature: 'net_bps', op: '<', value: 1 }] })).toBe(
      'net after fees (bps) < 1',
    );
    expect(prettyExpr({ not: { any: [{ feature: 'vol_20', op: '>', value: 2 }] } })).toBe(
      'NOT volatility (20) > 2',
    );
  });
  it('never emits raw JSON', () => {
    const text = prettyExpr(rule.when);
    expect(text).not.toContain('{');
    expect(text).not.toContain('"feature"');
  });
});

describe('exprLines / exprTreeText', () => {
  it('produces an indented tree, one node per line', () => {
    expect(exprLines(rule.when)).toEqual([
      { depth: 0, text: 'ALL of' },
      { depth: 1, text: 'spread (bps) > 12' },
      { depth: 1, text: 'ANY of' },
      { depth: 2, text: 'hour (UTC) < 6' },
      { depth: 2, text: 'hour (UTC) ≥ 20' },
      { depth: 1, text: 'NOT' },
      { depth: 2, text: 'quote age (ms) > 1500.5' },
    ]);
    expect(exprTreeText(rule.when).split('\n')).toEqual([
      'ALL of',
      '  • spread (bps) > 12',
      '  • ANY of',
      '    • hour (UTC) < 6',
      '    • hour (UTC) ≥ 20',
      '  • NOT',
      '    • quote age (ms) > 1500.5',
    ]);
  });
});

describe('scope and thresholds', () => {
  it('describes the chain and venue legs', () => {
    expect(prettyScope(rule)).toBe('solana · buy raydium → sell orca');
    expect(prettyScope({ ...rule, chain: 'any', buyVenue: undefined, sellVenue: undefined })).toBe(
      'any chain · any venue pair',
    );
    expect(prettyScope({ ...rule, sellVenue: undefined }, (v) => v.toUpperCase())).toBe(
      'solana · buy RAYDIUM',
    );
  });
  it('formats thresholds with the shared number rules', () => {
    expect(prettyThresholds(rule)).toBe(
      'net ≥ 5.0 bps · notional ≤ $1,000.00 · edge +8.0 bps · confidence 70.0%',
    );
    expect(prettyThresholds({ ...rule, expectedEdgeBps: -2 })).toContain('edge -2.0 bps');
  });
});
