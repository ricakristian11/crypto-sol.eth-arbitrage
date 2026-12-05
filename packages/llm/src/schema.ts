import {
  COND_OPS,
  FEATURE_NAMES,
  PatternRuleProposalSchema,
  RULE_LIMITS,
  countConditions,
  exprDepth,
  findVenue,
  normalizeRule,
  type Chain,
  type Expr,
  type PatternRule,
  type PatternRuleProposal,
} from '@arb/core';
import { z } from 'zod';
import type { RejectedProposal } from './types.js';

/**
 * Structured-outputs schema (what the model is constrained to at generation time, sent as
 * `LLM_OUTPUT_JSON_SCHEMA`). It stays inside the JSON Schema subset structured outputs accept: closed
 * objects, enums, nullable strings, plain numbers. No numeric `min`/`max`, string `regex`/length, tuples
 * or `uniqueItems` (those are rejected by the API), and no `z.lazy`: the expression is unrolled to
 * `RULE_LIMITS.maxDepth` so the model cannot nest deeper.
 *
 * The response is not trusted to honour it (a fallback model, or a platform without constrained
 * decoding): `validateProposals` re-checks every pattern against `LlmPatternSchema` on its own, then
 * enforces bounds and the condition cap with the core schema, so one bad rule is one `rejected` entry.
 */
export const LlmCondSchema = z.strictObject({
  feature: z.enum(FEATURE_NAMES),
  op: z.enum(COND_OPS),
  value: z.number(),
});

function exprAt(depth: number): z.ZodType<Expr> {
  if (depth === 0) return LlmCondSchema;
  const child = exprAt(depth - 1);
  return z.union([
    LlmCondSchema,
    z.strictObject({ all: z.array(child) }),
    z.strictObject({ any: z.array(child) }),
    z.strictObject({ not: child }),
  ]);
}

export const LlmExprSchema: z.ZodType<Expr> = exprAt(RULE_LIMITS.maxDepth);

export const LlmPatternSchema = z.strictObject({
  name: z.string(),
  hypothesis: z.string(),
  chain: z.enum(['solana', 'ethereum', 'any']),
  buyVenue: z.string().nullable(),
  sellVenue: z.string().nullable(),
  when: LlmExprSchema,
  minNetBps: z.number(),
  maxNotionalUsd: z.number(),
  expectedEdgeBps: z.number(),
  confidence: z.number(),
});
export type LlmPattern = z.infer<typeof LlmPatternSchema>;

export const LlmOutputSchema = z.strictObject({
  patterns: z.array(LlmPatternSchema),
  notes: z.string(),
});
export type LlmOutput = z.infer<typeof LlmOutputSchema>;

/**
 * What a response must parse to as a whole: the envelope only. Its patterns stay `unknown` until
 * `validateProposals` checks them one by one. An `LlmOutput` is a valid envelope.
 */
export const LlmEnvelopeSchema = z.strictObject({
  patterns: z.array(z.unknown()),
  notes: z.string(),
});
export type LlmEnvelope = z.infer<typeof LlmEnvelopeSchema>;

/**
 * The JSON schema sent as `output_config.format.schema`: zod's own conversion of `LlmOutputSchema`,
 * which already is inside the supported subset (`schema.test.ts` asserts the keyword list). The SDK's
 * `zodOutputFormat` is not used for it because its transform keeps only the keywords it knows and moves
 * the rest into `description`, `enum` included, which would leave feature, operator and chain as free
 * strings at generation time.
 */
export function buildOutputJsonSchema(): Record<string, unknown> {
  const schema: Record<string, unknown> = { ...z.toJSONSchema(LlmOutputSchema, { reused: 'ref' }) };
  delete schema.$schema;
  return schema;
}

export const LLM_OUTPUT_JSON_SCHEMA: Record<string, unknown> = buildOutputJsonSchema();

export interface ValidatedProposals {
  rules: PatternRule[];
  rejected: RejectedProposal[];
}

/** A structurally parsed pattern as the core proposal schema expects it (null venues omitted). */
export function toProposalInput(pattern: LlmPattern): Record<string, unknown> {
  const input: Record<string, unknown> = {
    name: pattern.name,
    hypothesis: pattern.hypothesis,
    chain: pattern.chain,
    when: pattern.when,
    minNetBps: pattern.minNetBps,
    maxNotionalUsd: pattern.maxNotionalUsd,
    expectedEdgeBps: pattern.expectedEdgeBps,
    confidence: pattern.confidence,
  };
  if (pattern.buyVenue !== null) input.buyVenue = pattern.buyVenue;
  if (pattern.sellVenue !== null) input.sellVenue = pattern.sellVenue;
  return input;
}

const MAX_DESCRIBED_ISSUES = 5;

function issueLabel(issue: z.core.$ZodIssue): string {
  if (issue.code === 'invalid_type') return `expected ${issue.expected}`;
  if (issue.code === 'invalid_value') return 'not an allowed value';
  if (issue.code === 'unrecognized_keys') return 'unknown field';
  if (issue.code === 'invalid_union') return 'not a valid expression';
  return issue.code;
}

/**
 * Zod issues of untrusted model output as `path: label` pairs from a fixed vocabulary. It never uses
 * `issue.message`, unknown key names or input values, all of which can quote model text
 * (docs/SECURITY.md 3.6); paths only hold keys of our own schema and array indices.
 */
export function describeIssues(
  issues: readonly z.core.$ZodIssue[],
  prefix = '',
  root = '(root)',
): string {
  const parts = issues.map((issue) => {
    const path = [prefix, ...issue.path.map((p) => String(p))].filter((p) => p !== '').join('.');
    return `${path === '' ? root : path}: ${issueLabel(issue)}`;
  });
  const unique = [...new Set(parts)];
  const shown = unique.slice(0, MAX_DESCRIBED_ISSUES);
  if (unique.length > shown.length) shown.push(`${String(unique.length - shown.length)} more`);
  return shown.join('; ');
}

function issueText(issues: readonly z.core.$ZodIssue[]): string {
  return issues
    .map((issue) => {
      const path = issue.path.map((p) => String(p)).join('.');
      return path === '' ? issue.message : `${path}: ${issue.message}`;
    })
    .join('; ');
}

/** Same wording as core's `capRule`, reported before the union error would hide it. */
function capIssue(when: Expr): string | null {
  const depth = exprDepth(when);
  if (depth > RULE_LIMITS.maxDepth)
    return `when: expression depth ${String(depth)} exceeds ${String(RULE_LIMITS.maxDepth)}`;
  const conds = countConditions(when);
  if (conds > RULE_LIMITS.maxConditions)
    return `when: ${String(conds)} conditions exceed ${String(RULE_LIMITS.maxConditions)}`;
  return null;
}

/** A rule for the other chain can never match the mined chain's snapshots: reject it up front. */
function chainIssue(rule: PatternRuleProposal, digestChain: Chain): string | null {
  if (rule.chain === 'any' || rule.chain === digestChain) return null;
  return `chain: rule targets '${rule.chain}' but the digest is '${digestChain}'`;
}

/** Named venues must exist on the digest's chain, also for a rule whose chain is 'any'. */
function venueIssue(rule: PatternRuleProposal, digestChain: Chain): string | null {
  const known = (id: string): boolean => findVenue(digestChain, id) !== undefined;
  if (rule.buyVenue !== undefined && !known(rule.buyVenue))
    return `buyVenue is not a venue id on chain '${digestChain}'`;
  if (rule.sellVenue !== undefined && !known(rule.sellVenue))
    return `sellVenue is not a venue id on chain '${digestChain}'`;
  if (rule.buyVenue !== undefined && rule.buyVenue === rule.sellVenue)
    return 'buyVenue and sellVenue must differ';
  return null;
}

const EXPR_KEYS = ['all', 'any', 'not'] as const;

/**
 * Why an untrusted `when` is not an expression of the rule language, as a path and a fixed label. It
 * only explains a failure `LlmExprSchema` found; recursion stops one level past `RULE_LIMITS.maxDepth`.
 */
function exprReason(value: unknown, path: string, depth: number): string | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    return `${path}: expected a condition or an all/any/not expression`;
  const node = value as Record<string, unknown>;
  const keys = Object.keys(node);
  const key = EXPR_KEYS.find((k) => keys.includes(k));
  if (key === undefined) {
    const cond = LlmCondSchema.safeParse(node);
    return cond.success ? null : describeIssues(cond.error.issues, path);
  }
  if (keys.length !== 1) return `${path}: an all/any/not expression has exactly one key`;
  if (depth >= RULE_LIMITS.maxDepth)
    return `when: expression depth exceeds ${String(RULE_LIMITS.maxDepth)}`;
  if (key === 'not') return exprReason(node.not, `${path}.not`, depth + 1);
  const children = node[key];
  if (!Array.isArray(children)) return `${path}.${key}: expected a list of expressions`;
  for (const [i, child] of children.entries()) {
    const reason = exprReason(child, `${path}.${key}.${String(i)}`, depth + 1);
    if (reason !== null) return reason;
  }
  return null;
}

/** The reason a pattern failed `LlmPatternSchema`: flat fields first, then the expression. */
function structuralReason(raw: unknown, issues: readonly z.core.$ZodIssue[]): string {
  const parts: string[] = [];
  const fields = issues.filter((issue) => issue.path[0] !== 'when');
  if (fields.length > 0) parts.push(describeIssues(fields, '', 'rule'));
  if (fields.length < issues.length && raw !== null && typeof raw === 'object') {
    const when: unknown = (raw as Record<string, unknown>).when;
    parts.push(
      when === undefined
        ? 'when: expected a condition or an all/any/not expression'
        : (exprReason(when, 'when', 0) ?? 'when: not a valid expression'),
    );
  }
  return parts.join('; ');
}

/**
 * Validates the patterns of a parsed envelope one by one, so that a single bad pattern becomes a
 * `rejected` entry instead of failing the run: first the structure (`LlmPatternSchema`: closed objects,
 * feature / operator / chain enums, depth <= 3), then the semantics with the core proposal schema
 * (bounds, <= 8 conditions, string lengths), the chain (`digestChain` or 'any': the registry stores the
 * rules under the mined chain, where a rule for the other chain would be dead weight), venue ids of
 * that chain from the registry, and content de-duplication.
 * Reasons never echo model text (docs/SECURITY.md 3.6); they name the field and the rule.
 */
export function validateProposals(output: LlmEnvelope, digestChain: Chain): ValidatedProposals {
  const rules: PatternRule[] = [];
  const rejected: RejectedProposal[] = [];
  const seen = new Map<string, number>();
  output.patterns.forEach((raw, index) => {
    const structural = LlmPatternSchema.safeParse(raw);
    if (!structural.success) {
      rejected.push({ index, reason: structuralReason(raw, structural.error.issues) });
      return;
    }
    const pattern = structural.data;
    const cap = capIssue(pattern.when);
    if (cap !== null) {
      rejected.push({ index, reason: cap });
      return;
    }
    const parsed = PatternRuleProposalSchema.safeParse(toProposalInput(pattern));
    if (!parsed.success) {
      rejected.push({ index, reason: issueText(parsed.error.issues) });
      return;
    }
    const scopeProblem =
      chainIssue(parsed.data, digestChain) ?? venueIssue(parsed.data, digestChain);
    if (scopeProblem !== null) {
      rejected.push({ index, reason: scopeProblem });
      return;
    }
    let rule: PatternRule;
    try {
      rule = normalizeRule(parsed.data);
    } catch (error) {
      const detail = error instanceof z.ZodError ? issueText(error.issues) : 'normalisation failed';
      rejected.push({ index, reason: detail });
      return;
    }
    const earlier = seen.get(rule.id);
    if (earlier !== undefined) {
      rejected.push({ index, reason: `duplicate of proposal ${String(earlier)}` });
      return;
    }
    seen.set(rule.id, index);
    rules.push(rule);
  });
  return { rules, rejected };
}
