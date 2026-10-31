import { z } from 'zod';
import { FEATURE_NAMES, type FeatureName } from '../features/names.js';
import type { Chain } from '../types.js';

export const COND_OPS = ['<', '<=', '>', '>='] as const;
export type CondOp = (typeof COND_OPS)[number];

export interface Cond {
  feature: FeatureName;
  op: CondOp;
  value: number;
}
export interface AllExpr {
  all: Expr[];
}
export interface AnyExpr {
  any: Expr[];
}
export interface NotExpr {
  not: Expr;
}
export type Expr = Cond | AllExpr | AnyExpr | NotExpr;

export type RuleChain = Chain | 'any';

/** What the LLM produces (ARCHITECTURE §3.7). Evaluated without eval; depth and size are capped. */
export interface PatternRule {
  id: string;
  name: string;
  hypothesis: string;
  chain: RuleChain;
  buyVenue?: string;
  sellVenue?: string;
  when: Expr;
  minNetBps: number;
  maxNotionalUsd: number;
  expectedEdgeBps: number;
  confidence: number;
}

export const RULE_LIMITS = {
  maxDepth: 3,
  maxConditions: 8,
  maxHypothesisChars: 400,
  maxNameChars: 80,
  maxIdChars: 64,
  maxVenueChars: 32,
  maxBranching: 8,
} as const;

const finite = z.number().refine((v) => Number.isFinite(v), { message: 'must be a finite number' });

export const CondSchema: z.ZodType<Cond> = z.object({
  feature: z.enum(FEATURE_NAMES),
  op: z.enum(COND_OPS),
  value: finite,
});

export const ExprSchema: z.ZodType<Expr> = z.lazy(() =>
  z.union([
    CondSchema,
    z.object({ all: z.array(ExprSchema).min(1).max(RULE_LIMITS.maxBranching) }),
    z.object({ any: z.array(ExprSchema).min(1).max(RULE_LIMITS.maxBranching) }),
    z.object({ not: ExprSchema }),
  ]),
);

export function isCond(expr: Expr): expr is Cond {
  return 'feature' in expr;
}

/** Nesting depth: a bare condition is 0, each all/any/not adds 1. */
export function exprDepth(expr: Expr): number {
  if (isCond(expr)) return 0;
  if ('not' in expr) return 1 + exprDepth(expr.not);
  const children = 'all' in expr ? expr.all : expr.any;
  return 1 + Math.max(0, ...children.map(exprDepth));
}

export function countConditions(expr: Expr): number {
  if (isCond(expr)) return 1;
  if ('not' in expr) return countConditions(expr.not);
  const children = 'all' in expr ? expr.all : expr.any;
  return children.reduce((n, c) => n + countConditions(c), 0);
}

const trimmed = (max: number): z.ZodString => z.string().trim().min(1).max(max);

export const PatternRuleSchema: z.ZodType<PatternRule> = z
  .object({
    id: trimmed(RULE_LIMITS.maxIdChars),
    name: trimmed(RULE_LIMITS.maxNameChars),
    hypothesis: z.string().trim().max(RULE_LIMITS.maxHypothesisChars),
    chain: z.enum(['solana', 'ethereum', 'any']),
    buyVenue: trimmed(RULE_LIMITS.maxVenueChars).optional(),
    sellVenue: trimmed(RULE_LIMITS.maxVenueChars).optional(),
    when: ExprSchema,
    minNetBps: finite.min(0).max(500),
    maxNotionalUsd: finite.min(1).max(1_000_000),
    expectedEdgeBps: finite.min(-1000).max(1000),
    confidence: finite.min(0).max(1),
  })
  .superRefine((rule, ctx) => {
    const depth = exprDepth(rule.when);
    if (depth > RULE_LIMITS.maxDepth) {
      ctx.addIssue({
        code: 'custom',
        path: ['when'],
        message: `expression depth ${String(depth)} exceeds ${String(RULE_LIMITS.maxDepth)}`,
      });
    }
    const conds = countConditions(rule.when);
    if (conds > RULE_LIMITS.maxConditions) {
      ctx.addIssue({
        code: 'custom',
        path: ['when'],
        message: `${String(conds)} conditions exceed ${String(RULE_LIMITS.maxConditions)}`,
      });
    }
  });

/** Rules as the LLM returns them: without an id (assigned by `normalizeRule`). */
export const PatternRuleProposalSchema = z.object({
  name: trimmed(RULE_LIMITS.maxNameChars),
  hypothesis: z.string().trim().max(RULE_LIMITS.maxHypothesisChars),
  chain: z.enum(['solana', 'ethereum', 'any']),
  buyVenue: trimmed(RULE_LIMITS.maxVenueChars).optional(),
  sellVenue: trimmed(RULE_LIMITS.maxVenueChars).optional(),
  when: ExprSchema,
  minNetBps: finite.min(0).max(500),
  maxNotionalUsd: finite.min(1).max(1_000_000),
  expectedEdgeBps: finite.min(-1000).max(1000),
  confidence: finite.min(0).max(1),
});

export type PatternRuleProposal = z.infer<typeof PatternRuleProposalSchema>;

export function parsePatternRule(input: unknown): PatternRule {
  return PatternRuleSchema.parse(input);
}

export function safeParsePatternRule(input: unknown): z.ZodSafeParseResult<PatternRule> {
  return PatternRuleSchema.safeParse(input);
}
