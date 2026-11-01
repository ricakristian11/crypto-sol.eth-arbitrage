import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import { PatternRuleSchema, RULE_LIMITS, type Expr } from '@arb/core';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { pattern } from './__fixtures__/anthropic.js';
import { LlmOutputSchema, LlmPatternSchema, validateProposals, type LlmOutput } from './schema.js';

const FORBIDDEN_KEYS = [
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
  'pattern',
  'minLength',
  'maxLength',
  'uniqueItems',
  'prefixItems',
];

/** Every key and every object node (depth-first) of a JSON document. */
function walk(value: unknown, visit: (node: Record<string, unknown>) => void): void {
  if (Array.isArray(value)) {
    for (const v of value) walk(v, visit);
  } else if (value !== null && typeof value === 'object') {
    const node = value as Record<string, unknown>;
    visit(node);
    for (const v of Object.values(node)) walk(v, visit);
  }
}

function cond(feature = 'spread_bps', value = 10): Expr {
  return { feature: feature as 'spread_bps', op: '>', value };
}

function nest(depth: number): Expr {
  let e: Expr = cond();
  for (let i = 0; i < depth; i += 1) e = { not: e };
  return e;
}

describe('LlmOutputSchema as structured-outputs JSON schema', () => {
  it('stays inside the supported subset: no numeric/string constraints, closed objects everywhere', () => {
    const raw = z.toJSONSchema(LlmOutputSchema, { reused: 'ref' });
    const format = zodOutputFormat(LlmOutputSchema);
    for (const schema of [raw, format.schema]) {
      const keys = new Set<string>();
      let objects = 0;
      walk(schema, (node) => {
        for (const k of Object.keys(node)) keys.add(k);
        const type = node.type;
        if (type === 'object' || (Array.isArray(type) && type.includes('object'))) {
          objects += 1;
          expect(node.additionalProperties).toBe(false);
        }
      });
      for (const k of FORBIDDEN_KEYS) expect(keys.has(k)).toBe(false);
      expect(objects).toBeGreaterThan(5);
      expect(keys.has('$ref')).toBe(true);
    }
    // zod emits enums and nullable types; the SDK transform keeps the type and carries the enum
    // values into the description, so the model still sees the closed lists.
    const rawKeys = new Set<string>();
    walk(raw, (node) => {
      for (const k of Object.keys(node)) rawKeys.add(k);
    });
    expect(rawKeys.has('enum')).toBe(true);
    expect(format.type).toBe('json_schema');
    const text = JSON.stringify(format.schema);
    expect(text).toContain('"feature"');
    expect(text).toContain('spread_bps');
    expect(text).toContain('["string","null"]');
  });

  it('accepts a valid output and parses nullable venues', () => {
    const out = LlmOutputSchema.parse({
      patterns: [pattern({ buyVenue: null, sellVenue: null })],
      notes: 'ok',
    });
    expect(out.patterns[0]?.buyVenue).toBeNull();
    expect(out.patterns[0]?.when).toEqual(pattern().when);
  });

  it('is unrolled to depth 3: depth 4 and unknown keys fail structurally, without z.lazy', () => {
    expect(LlmPatternSchema.safeParse(pattern({ when: nest(RULE_LIMITS.maxDepth) })).success).toBe(
      true,
    );
    expect(
      LlmPatternSchema.safeParse(pattern({ when: nest(RULE_LIMITS.maxDepth + 1) })).success,
    ).toBe(false);
    expect(LlmPatternSchema.safeParse({ ...pattern(), extra: 1 }).success).toBe(false);
    expect(LlmPatternSchema.safeParse(pattern({ when: cond('rsi_14') })).success).toBe(false);
    const deep = nest(50_000);
    expect(LlmPatternSchema.safeParse(pattern({ when: deep })).success).toBe(false);
  });
});

describe('validateProposals (semantic validation with core)', () => {
  it('normalises valid proposals, assigns server-side ids and keeps order', () => {
    const { rules, rejected } = validateProposals({
      patterns: [pattern(), pattern({ name: '  Second  rule ', buyVenue: null, sellVenue: null })],
      notes: '',
    });
    expect(rejected).toEqual([]);
    expect(rules).toHaveLength(2);
    expect(rules[0]?.id).toMatch(/^rule_[0-9a-f]{8}$/);
    expect(rules[0]?.buyVenue).toBe('raydium');
    expect(rules[1]?.name).toBe('Second rule');
    expect(rules[1]?.buyVenue).toBeUndefined();
    for (const rule of rules) expect(PatternRuleSchema.safeParse(rule).success).toBe(true);
  });

  it('rejects depth 4, 9 conditions, unknown features and out-of-bound numbers', () => {
    const nine: Expr = { all: Array.from({ length: 9 }, (_, i) => cond('spread_bps', i)) };
    const out: LlmOutput = {
      patterns: [
        pattern({ when: nest(4) }),
        pattern({ when: nine }),
        pattern({ when: cond('rsi_14') }),
        pattern({ minNetBps: 600 }),
        pattern({ confidence: 1.5 }),
        pattern({ maxNotionalUsd: 0 }),
        pattern({ name: '   ' }),
        pattern({ when: { all: [] } as unknown as Expr }),
        pattern(),
      ],
      notes: '',
    };
    const { rules, rejected } = validateProposals(out);
    expect(rules).toHaveLength(1);
    expect(rejected.map((r) => r.index)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(rejected[0]?.reason).toMatch(/depth 4 exceeds 3/);
    expect(rejected[1]?.reason).toMatch(/9 conditions exceed 8/);
    expect(rejected[2]?.reason).toMatch(/when/);
    expect(rejected[2]?.reason).not.toContain('rsi_14');
    expect(rejected[3]?.reason).toMatch(/minNetBps/);
    expect(rejected[4]?.reason).toMatch(/confidence/);
    expect(rejected[5]?.reason).toMatch(/maxNotionalUsd/);
    expect(rejected[6]?.reason).toMatch(/name/);
    expect(rejected[7]?.reason).toMatch(/when/);
  });

  it('rejects venues outside the registry for the chain, equal venues and duplicates', () => {
    const { rules, rejected } = validateProposals({
      patterns: [
        pattern({ buyVenue: 'uniswap-v3-500' }),
        pattern({ chain: 'ethereum', sellVenue: 'orca', buyVenue: 'binance' }),
        pattern({ buyVenue: 'orca', sellVenue: 'orca' }),
        pattern({ chain: 'any', buyVenue: 'binance', sellVenue: 'uniswap-v3-500' }),
        pattern({ buyVenue: 'kraken<script>', sellVenue: null }),
        pattern(),
        pattern({ name: 'Raydium   to Orca wide spread' }),
      ],
      notes: '',
    });
    expect(rules).toHaveLength(2);
    expect(rejected.map((r) => r.index)).toEqual([0, 1, 2, 4, 6]);
    expect(rejected[0]?.reason).toBe("buyVenue is not a venue id on chain 'solana'");
    expect(rejected[1]?.reason).toBe("sellVenue is not a venue id on chain 'ethereum'");
    expect(rejected[2]?.reason).toBe('buyVenue and sellVenue must differ');
    expect(rejected[3]?.reason).not.toContain('<script>');
    expect(rejected[4]?.reason).toBe('duplicate of proposal 5');
  });
});
