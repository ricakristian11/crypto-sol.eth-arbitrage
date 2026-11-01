/** GET /api/models and PUT /api/models/selected: 403 in prod (the package is not even loaded). */
import { SelectModelWireSchema, type ModelsWire } from '@arb/core';
import type { FastifyInstance } from 'fastify';
import { HttpError } from '../errors.js';
import type { RouteContext } from './context.js';
import { validate } from './validate.js';

const SelectModelSchema = SelectModelWireSchema.strict();

export function registerModelRoutes(app: FastifyInstance, ctx: RouteContext): void {
  const guard = (): void => {
    if (!ctx.config.llm.enabled) {
      throw new HttpError(403, 'llm_disabled', 'model selection is disabled in this environment');
    }
  };

  app.get('/api/models', (): ModelsWire => {
    guard();
    return ctx.orchestrator.models();
  });

  app.put('/api/models/selected', (request): ModelsWire => {
    guard();
    const body = validate(SelectModelSchema, request.body, 'body');
    return ctx.orchestrator.selectModel(body.model);
  });
}
