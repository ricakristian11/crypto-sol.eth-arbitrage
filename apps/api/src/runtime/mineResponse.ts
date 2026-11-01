/**
 * POST /api/patterns/mine response. The dashboard reads it defensively (`patterns`, `refusal`,
 * `trialsEvaluated`, `usage`, `model`); the schema here is the API-side contract and is asserted in tests.
 */
import { ChainSchema, PatternWireSchema } from '@arb/core';
import { z } from 'zod';

const finite = z.number().refine((v) => Number.isFinite(v), { error: 'must be a finite number' });

export const MineResponseWireSchema = z.strictObject({
  runId: z.string().min(1),
  chain: ChainSchema,
  provider: z.string().min(1),
  model: z.string().min(1),
  requestedModel: z.string().min(1),
  effort: z.enum(['low', 'medium', 'high']),
  ts: finite,
  patterns: z.array(PatternWireSchema),
  rejected: z.array(z.strictObject({ index: finite, reason: z.string() })),
  dropped: finite,
  refused: z
    .strictObject({ category: z.string().nullable(), explanation: z.string().nullable() })
    .nullable(),
  /** Human-readable refusal text (null when the model answered). */
  refusal: z.string().nullable(),
  usage: z.strictObject({
    inputTokens: finite,
    outputTokens: finite,
    cacheReadInputTokens: finite,
    cacheCreationInputTokens: finite,
    costUsd: finite,
  }),
  costUsd: finite,
  spentTodayUsd: finite,
  remainingTodayUsd: finite,
  trialsEvaluated: finite,
  notes: z.string().max(500),
  servedByFallback: z.boolean(),
});
export type MineResponse = z.infer<typeof MineResponseWireSchema>;
