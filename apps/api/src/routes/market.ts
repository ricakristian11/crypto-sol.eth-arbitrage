/** GET /api/prices, GET /api/opportunities, GET /api/signals. */
import type { OpportunityViewWire, PricesWire, SignalsWire } from '@arb/core';
import type { FastifyInstance } from 'fastify';
import { opportunityViewToWire } from '../ws/hub.js';
import { chainFromQuery, type RouteContext } from './context.js';

export function registerMarketRoutes(app: FastifyInstance, ctx: RouteContext): void {
  app.get('/api/prices', (request): PricesWire => {
    const chain = chainFromQuery(ctx, request.query);
    return ctx.orchestrator.runtime(chain).quotes();
  });

  app.get('/api/opportunities', (request): OpportunityViewWire[] => {
    const chain = chainFromQuery(ctx, request.query);
    return ctx.orchestrator.runtime(chain).opportunities().map(opportunityViewToWire);
  });

  app.get('/api/signals', (request): SignalsWire => {
    const chain = chainFromQuery(ctx, request.query);
    return ctx.orchestrator.runtime(chain).signals();
  });
}
