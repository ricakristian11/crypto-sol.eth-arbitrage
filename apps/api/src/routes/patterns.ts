/** LLM patterns: list, mine (403 in prod, 429 per-IP bucket), activate/deactivate. */
import { MineRequestWireSchema, PatternUpdateWireSchema, type PatternWire } from '@arb/core';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { HttpError } from '../errors.js';
import type { MineResponse } from '../runtime/mineResponse.js';
import { TokenBucket } from '../runtime/tokenBucket.js';
import { chainFromQuery, type RouteContext } from './context.js';
import { validate } from './validate.js';

/** SECURITY §3.7: a burst of two mining requests per address, then one every 30 s. */
export const MINE_RATE_CAPACITY = 2;
export const MINE_RATE_REFILL_MS = 30_000;

const MineBodySchema = MineRequestWireSchema.strict();
const PatternUpdateSchema = PatternUpdateWireSchema.strict();
const PatternParamsSchema = z.strictObject({
  id: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[A-Za-z0-9_-]+$/, 'pattern ids are letters, digits, _ and -'),
});

export function registerPatternRoutes(app: FastifyInstance, ctx: RouteContext): void {
  const bucket = new TokenBucket({
    capacity: MINE_RATE_CAPACITY,
    refillMs: MINE_RATE_REFILL_MS,
    now: () => ctx.clock.now(),
  });

  app.get('/api/patterns', (request): PatternWire[] => {
    const chain = chainFromQuery(ctx, request.query);
    return ctx.orchestrator.patterns.list(chain);
  });

  app.post('/api/patterns/mine', async (request, reply: FastifyReply): Promise<MineResponse> => {
    // 403 before any other work in prod (SECURITY §3.7).
    if (!ctx.config.llm.enabled) {
      throw new HttpError(403, 'llm_disabled', 'the LLM miner is disabled in this environment');
    }
    const take = bucket.take(request.ip);
    if (!take.ok) {
      const seconds = Math.ceil(take.retryAfterMs / 1000);
      reply.header('retry-after', String(seconds));
      throw new HttpError(
        429,
        'rate_limited',
        `mining is rate limited; retry in ${String(seconds)} s`,
      );
    }
    const chain = chainFromQuery(ctx, request.query);
    const body = validate(MineBodySchema, request.body ?? {}, 'body');
    return ctx.orchestrator.mine(chain, body.model);
  });

  app.put('/api/patterns/:id', (request): PatternWire => {
    const params = validate(PatternParamsSchema, request.params, 'params');
    const body = validate(PatternUpdateSchema, request.body, 'body');
    const chain = chainFromQuery(ctx, request.query);
    const registry = ctx.orchestrator.patterns;
    const result = body.active
      ? registry.activate(chain, params.id)
      : registry.deactivate(chain, params.id);
    if (!result.ok) {
      if (result.code === 'not_found') throw new HttpError(404, 'not_found', result.reason);
      throw new HttpError(409, 'not_eligible', `cannot activate: ${result.reason}`);
    }
    const entry = registry.get(chain, params.id);
    if (entry === undefined) throw new HttpError(404, 'not_found', `no pattern '${params.id}'`);
    return {
      rule: entry.rule,
      score: entry.score,
      status: entry.status,
      source: entry.source,
      ...(entry.reason === undefined ? {} : { reason: entry.reason }),
    };
  });
}
