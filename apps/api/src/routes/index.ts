import type { FastifyInstance } from 'fastify';
import type { RouteContext } from './context.js';
import { registerMarketRoutes } from './market.js';
import { registerModelRoutes } from './models.js';
import { registerPaperRoutes } from './paper.js';
import { registerPatternRoutes } from './patterns.js';
import { registerSystemRoutes } from './system.js';

export type { RouteContext } from './context.js';

/** Every REST endpoint of ARCHITECTURE §6. */
export function registerRoutes(app: FastifyInstance, ctx: RouteContext): void {
  registerSystemRoutes(app, ctx);
  registerMarketRoutes(app, ctx);
  registerPaperRoutes(app, ctx);
  registerPatternRoutes(app, ctx);
  registerModelRoutes(app, ctx);
}
