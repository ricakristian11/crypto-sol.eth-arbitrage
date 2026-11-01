/** GET /api/health, GET /api/config, GET|PUT /api/chain. */
import { ChainWireSchema, type ChainWire, type HealthWire, type PublicConfigWire } from '@arb/core';
import type { FastifyInstance } from 'fastify';
import { publicConfig } from '../config.js';
import { chainFromQuery, type RouteContext } from './context.js';
import { validate } from './validate.js';

const ChainBodySchema = ChainWireSchema.strict();

export function registerSystemRoutes(app: FastifyInstance, ctx: RouteContext): void {
  app.get('/api/health', (): HealthWire => ctx.orchestrator.health());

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
