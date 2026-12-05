/** GET /api/health (503 when not ok), GET /api/config, GET|PUT /api/chain. */
import { ChainWireSchema, type ChainWire, type HealthWire, type PublicConfigWire } from '@arb/core';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { publicConfig } from '../config.js';
import { chainFromQuery, type RouteContext } from './context.js';
import { validate } from './validate.js';

const ChainBodySchema = ChainWireSchema.strict();

export function registerSystemRoutes(app: FastifyInstance, ctx: RouteContext): void {
  // Same body either way; the status is what Docker's HEALTHCHECK and the ALB look at (`r.ok`).
  app.get('/api/health', (_request, reply: FastifyReply): HealthWire => {
    const health = ctx.orchestrator.health();
    if (!health.ok) void reply.code(503);
    return health;
  });

  app.get('/api/config', (): PublicConfigWire =>
    publicConfig(ctx.config, {
      activeChain: ctx.orchestrator.activeChain(),
      llm: ctx.orchestrator.llmStatus(),
    }),
  );

  app.get('/api/chain', (request): ChainWire => {
    // `?chain=` is accepted for symmetry; the answer is always the active chain.
    chainFromQuery(ctx, request.query);
    return { chain: ctx.orchestrator.activeChain() };
  });

  app.put('/api/chain', (request): ChainWire => {
    const body = validate(ChainBodySchema, request.body, 'body');
    return { chain: ctx.orchestrator.setActiveChain(body.chain) };
  });
}
