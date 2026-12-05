import {
  CHAINS,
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
 * Structured-outputs schema (what the model is constrained to at generation time). It stays inside the
 * JSON Schema subset structured outputs accept: closed objects, enums, nullable strings, plain numbers.
 * No numeric `min`/`max`, string `regex`/length, tuples or `uniqueItems` (those are rejected by the API),
 * and no `z.lazy`: the expression is unrolled to `RULE_LIMITS.maxDepth` so the model cannot nest deeper.
 * Bounds and the condition cap are enforced afterwards by `validateProposals` with the core schema.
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
export function describeIssues(issues: readonly z.core.$ZodIssue[], prefix = ''): string {
  const parts = issues.map((issue) => {
    const path = [prefix, ...issue.path.map((p) => String(p))].filter((p) => p !== '').join('.');
    return `${path === '' ? '(root)' : path}: ${issueLabel(issue)}`;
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

function venueIssue(rule: PatternRuleProposal): string | null {
  const chains: readonly Chain[] = rule.chain === 'any' ? CHAINS : [rule.chain];
  const known = (id: string): boolean => chains.some((chain) => findVenue(chain, id) !== undefined);
  if (rule.buyVenue !== undefined && !known(rule.buyVenue))
    return `buyVenue is not a venue id on chain '${rule.chain}'`;
  if (rule.sellVenue !== undefined && !known(rule.sellVenue))
    return `sellVenue is not a venue id on chain '${rule.chain}'`;
  if (rule.buyVenue !== undefined && rule.buyVenue === rule.sellVenue)
    return 'buyVenue and sellVenue must differ';
  return null;
}

/**
 * Semantic validation after structural parsing: the core proposal schema (bounds, depth <= 3,
 * <= 8 conditions, feature enum, string lengths), venue ids from the registry, and content
 * de-duplication. Reasons never echo model text (docs/SECURITY.md 3.6); they name the field and the rule.
 */
export function validateProposals(output: LlmOutput): ValidatedProposals {
  const rules: PatternRule[] = [];
  const rejected: RejectedProposal[] = [];
  const seen = new Map<string, number>();
  output.patterns.forEach((pattern, index) => {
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
    const venueProblem = venueIssue(parsed.data);
    if (venueProblem !== null) {
      rejected.push({ index, reason: venueProblem });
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
