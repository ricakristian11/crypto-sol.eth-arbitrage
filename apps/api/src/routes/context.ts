import type { Chain } from '@arb/core';
import { ChainQueryWireSchema } from '@arb/core';
import type { Clock, Logger } from '@arb/feeds';
import type { AppConfig } from '../config.js';
import type { Orchestrator } from '../runtime/orchestrator.js';
import type { Hub } from '../ws/hub.js';
import { validate } from './validate.js';

export interface RouteContext {
  config: AppConfig;
  orchestrator: Orchestrator;
  hub: Hub;
  clock: Clock;
  logger: Logger;
}

const ChainQuerySchema = ChainQueryWireSchema.strict();

/** `?chain=` (validated) or the active chain. */
export function chainFromQuery(ctx: RouteContext, query: unknown): Chain {
  const parsed = validate(ChainQuerySchema, query ?? {}, 'query');
  return parsed.chain ?? ctx.orchestrator.activeChain();
}
