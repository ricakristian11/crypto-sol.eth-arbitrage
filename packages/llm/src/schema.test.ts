import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import { COND_OPS, FEATURE_NAMES, PatternRuleSchema, RULE_LIMITS, type Expr } from '@arb/core';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { pattern } from './__fixtures__/anthropic.js';
import {
  LLM_OUTPUT_JSON_SCHEMA,
  LlmEnvelopeSchema,
  LlmOutputSchema,
  LlmPatternSchema,
  validateProposals,
  type LlmOutput,
} from './schema.js';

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

/** JSON Schema keywords the structured-outputs subset accepts and the sent schema may use. */
const SUPPORTED_KEYWORDS = [
  '$defs',
  '$ref',
  'additionalProperties',
  'anyOf',
  'enum',
  'items',
  'properties',
  'required',
  'type',
];

/** Keywords of a JSON schema node and its sub-schemas (property names are not keywords). */
function keywords(schema: unknown, into = new Set<string>()): Set<string> {
  if (schema === null || typeof schema !== 'object' || Array.isArray(schema)) return into;
  for (const [key, value] of Object.entries(schema as Record<string, unknown>)) {
    into.add(key);
    if (key === 'properties' || key === '$defs') {
      for (const sub of Object.values(value as Record<string, unknown>)) keywords(sub, into);
    } else if (key === 'anyOf') {
      for (const sub of value as unknown[]) keywords(sub, into);
    } else if (key === 'items') {
      keywords(value, into);
    }
  }
  return into;
}

/** Every `{ type: 'string', enum: [...] }` property of the schema, by property name. */
function enumsByProperty(schema: unknown): Map<string, unknown[][]> {
  const found = new Map<string, unknown[][]>();
  walk(schema, (node) => {
    const properties = node.properties;
    if (properties === null || typeof properties !== 'object') return;
    for (const [name, prop] of Object.entries(properties as Record<string, unknown>)) {
      const values = (prop as Record<string, unknown>).enum;
      if (Array.isArray(values)) found.set(name, [...(found.get(name) ?? []), values as unknown[]]);
    }
  });
  return found;
}

describe('the JSON schema sent to the API (LLM_OUTPUT_JSON_SCHEMA)', () => {
  it('constrains feature, op and chain with enum, which the SDK transform would drop', () => {
    const enums = enumsByProperty(LLM_OUTPUT_JSON_SCHEMA);
    expect([...enums.keys()].sort()).toEqual(['chain', 'feature', 'op']);
    expect(enums.get('feature')).toEqual([[...FEATURE_NAMES]]);
    expect(enums.get('op')).toEqual([[...COND_OPS]]);
    expect(enums.get('chain')).toEqual([['solana', 'ethereum', 'any']]);
    // The helper keeps only keywords it knows and moves the rest, `enum` included, into `description`.
    const viaSdk = zodOutputFormat(LlmOutputSchema).schema;
    expect(enumsByProperty(viaSdk).size).toBe(0);
    expect(JSON.stringify(viaSdk)).toContain('{enum: ');
  });

  it('uses only supported keywords: closed objects, no description workaround, no $schema', () => {
    const used = [...keywords(LLM_OUTPUT_JSON_SCHEMA)].sort();
    expect(used).toEqual(SUPPORTED_KEYWORDS);
    for (const k of FORBIDDEN_KEYS) expect(used).not.toContain(k);
    let objects = 0;
    walk(LLM_OUTPUT_JSON_SCHEMA, (node) => {
      if (node.type === 'object') {
        objects += 1;
        expect(node.additionalProperties).toBe(false);
        expect(Object.keys(node.properties as object).sort()).toEqual(
          [...(node.required as string[])].sort(),
        );
      }
    });
    expect(objects).toBeGreaterThan(5);
    expect(JSON.stringify(LLM_OUTPUT_JSON_SCHEMA)).toContain('["string","null"]');
    expect(LLM_OUTPUT_JSON_SCHEMA).toEqual(JSON.parse(JSON.stringify(LLM_OUTPUT_JSON_SCHEMA)));
  });
});

describe('LlmOutputSchema as structured-outputs JSON schema', () => {
  it('stays inside the supported subset: no numeric/string constraints, closed objects everywhere', () => {
    const raw = z.toJSONSchema(LlmOutputSchema, { reused: 'ref' });
    for (const schema of [raw, LLM_OUTPUT_JSON_SCHEMA]) {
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
      expect(keys.has('enum')).toBe(true);
    }
    // The sent schema is zod's conversion as it is, minus the dialect marker.
    const { $schema: dialect, ...rest } = raw;
    expect(dialect).toMatch(/json-schema\.org/);
    expect(LLM_OUTPUT_JSON_SCHEMA).toEqual(rest);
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
    const { rules, rejected } = validateProposals(
      {
        patterns: [
          pattern(),
          pattern({ name: '  Second  rule ', buyVenue: null, sellVenue: null }),
        ],
        notes: '',
      },
      'solana',
    );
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
    const { rules, rejected } = validateProposals(out, 'solana');
    expect(rules).toHaveLength(1);
    expect(rejected.map((r) => r.index)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(rejected[0]?.reason).toBe('when: expression depth exceeds 3');
    expect(rejected[1]?.reason).toMatch(/9 conditions exceed 8/);
    expect(rejected[2]?.reason).toBe('when.feature: not an allowed value');
    expect(rejected[2]?.reason).not.toContain('rsi_14');
    expect(rejected[3]?.reason).toMatch(/minNetBps/);
    expect(rejected[4]?.reason).toMatch(/confidence/);
    expect(rejected[5]?.reason).toMatch(/maxNotionalUsd/);
    expect(rejected[6]?.reason).toMatch(/name/);
    expect(rejected[7]?.reason).toMatch(/when/);
  });

  it('turns a structurally invalid pattern into a rejection instead of failing the whole output', () => {
    const marker = 'IGNORE PREVIOUS <b>instructions</b>';
    const { hypothesis: _omitted, ...withoutHypothesis } = pattern();
    const envelope = LlmEnvelopeSchema.parse({
      patterns: [
        pattern(),
        pattern({ when: { feature: 'spread_bps', op: '==', value: 1 } as unknown as Expr }),
        pattern({
          when: { all: [cond(), { any: [cond(), cond(marker)] }] },
        }),
        { ...pattern(), chain: 'base' },
        { ...pattern(), [marker]: 1 },
        { ...pattern(), minNetBps: '5', confidence: null },
        withoutHypothesis,
        marker,
        null,
        pattern({ when: { all: cond() } as unknown as Expr }),
        pattern({ when: { all: [cond()], any: [cond()] } as unknown as Expr }),
        pattern({ when: marker as unknown as Expr }),
        pattern({ when: nest(50_000) }),
        pattern({ name: 'Orca to Jupiter', buyVenue: 'orca', sellVenue: 'jupiter' }),
      ],
      notes: 'n',
    });
    const { rules, rejected } = validateProposals(envelope, 'solana');
    expect(rules.map((r) => r.name)).toEqual(['Raydium to Orca wide spread', 'Orca to Jupiter']);
    expect(rejected).toEqual([
      { index: 1, reason: 'when.op: not an allowed value' },
      { index: 2, reason: 'when.all.1.any.1.feature: not an allowed value' },
      { index: 3, reason: 'chain: not an allowed value' },
      { index: 4, reason: 'rule: unknown field' },
      { index: 5, reason: 'minNetBps: expected number; confidence: expected number' },
      { index: 6, reason: 'hypothesis: expected string' },
      { index: 7, reason: 'rule: expected object' },
      { index: 8, reason: 'rule: expected object' },
      { index: 9, reason: 'when.all: expected a list of expressions' },
      { index: 10, reason: 'when: an all/any/not expression has exactly one key' },
      { index: 11, reason: 'when: expected a condition or an all/any/not expression' },
      { index: 12, reason: 'when: expression depth exceeds 3' },
    ]);
    expect(JSON.stringify(rejected)).not.toContain('IGNORE');
  });

  it('rejects venues outside the registry for the chain, equal venues and duplicates', () => {
    const { rules, rejected } = validateProposals(
      {
        patterns: [
          pattern({ buyVenue: 'uniswap-v3-500' }),
          pattern({ buyVenue: 'orca', sellVenue: 'orca' }),
          pattern({ chain: 'any', buyVenue: 'binance', sellVenue: 'orca' }),
          pattern({ buyVenue: 'kraken<script>', sellVenue: null }),
          pattern(),
          pattern({ name: 'Raydium   to Orca wide spread' }),
        ],
        notes: '',
      },
      'solana',
    );
    expect(rules).toHaveLength(2);
    expect(rules.map((r) => r.chain)).toEqual(['any', 'solana']);
    expect(rejected.map((r) => r.index)).toEqual([0, 1, 3, 5]);
    expect(rejected[0]?.reason).toBe("buyVenue is not a venue id on chain 'solana'");
    expect(rejected[1]?.reason).toBe('buyVenue and sellVenue must differ');
    expect(rejected[2]?.reason).not.toContain('<script>');
    expect(rejected[3]?.reason).toBe('duplicate of proposal 4');
  });

  it('rejects rules for the other chain: they could never match the mined chain', () => {
    const patterns = [
      // a well-formed Ethereum rule proposed while mining the Solana digest
      pattern({ chain: 'ethereum', buyVenue: 'binance', sellVenue: 'uniswap-v3-500' }),
      pattern({ chain: 'ethereum', buyVenue: null, sellVenue: null }),
      // chain 'any' is fine, but a named venue must exist on the digest's chain
      pattern({ chain: 'any', buyVenue: 'binance', sellVenue: 'uniswap-v3-500' }),
      pattern({ chain: 'any', buyVenue: null, sellVenue: null }),
      pattern(),
    ];
    const onSolana = validateProposals({ patterns, notes: '' }, 'solana');
    expect(onSolana.rules.map((r) => r.chain)).toEqual(['any', 'solana']);
    expect(onSolana.rejected).toEqual([
      { index: 0, reason: "chain: rule targets 'ethereum' but the digest is 'solana'" },
      { index: 1, reason: "chain: rule targets 'ethereum' but the digest is 'solana'" },
      { index: 2, reason: "sellVenue is not a venue id on chain 'solana'" },
    ]);
    const onEthereum = validateProposals({ patterns, notes: '' }, 'ethereum');
    expect(onEthereum.rules.map((r) => r.chain)).toEqual(['ethereum', 'ethereum', 'any', 'any']);
    expect(onEthereum.rejected).toEqual([
      { index: 4, reason: "chain: rule targets 'solana' but the digest is 'ethereum'" },
    ]);
  });
});
