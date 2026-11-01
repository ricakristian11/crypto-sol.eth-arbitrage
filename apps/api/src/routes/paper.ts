/** Paper ledger: state, trades, settings, reset (ARCHITECTURE §6). */
import {
  PaperSettingsPatchWireSchema,
  TradesQueryWireSchema,
  paperStateToWire,
  paperTradeToWire,
  type PaperSettingsWire,
  type PaperStateWire,
  type PaperTradesWire,
} from '@arb/core';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { chainFromQuery, type RouteContext } from './context.js';
import { validate } from './validate.js';

/** SECURITY §3.4: `?limit=` capped at 1 000 trades per request. */
export const MAX_TRADES_LIMIT = 1_000;
export const DEFAULT_TRADES_LIMIT = 200;

const TradesQuerySchema = TradesQueryWireSchema.strict();
/**
 * Wire bounds plus the stricter API bounds of SECURITY §3.4 (notional ≥ 1, minNetBps ≥ 0) and the
 * sizing invariant: every venue quote carries LP fee, price impact and CEX slippage computed by the
 * feeds for `NOTIONAL_USD`, so the paper notional cannot be re-sized at runtime without re-quoting
 * (a larger notional would scale the shown profit linearly while the impact stayed fixed).
 */
function settingsBodySchema(quotedNotionalUsd: number) {
  return PaperSettingsPatchWireSchema.strict().superRefine((v, ctx) => {
    if (v.notionalUsd !== undefined && v.notionalUsd < 1) {
      ctx.addIssue({ code: 'custom', path: ['notionalUsd'], message: 'must be ≥ 1' });
    } else if (v.notionalUsd !== undefined && v.notionalUsd !== quotedNotionalUsd) {
      ctx.addIssue({
        code: 'custom',
        path: ['notionalUsd'],
        message: `must equal the quoted notional ${String(quotedNotionalUsd)} (NOTIONAL_USD): venue quotes carry impact and slippage for that size only`,
      });
    }
    if (v.minNetBps !== undefined && v.minNetBps < 0) {
      ctx.addIssue({ code: 'custom', path: ['minNetBps'], message: 'must be ≥ 0' });
    }
  });
}
/** POST /api/paper/reset takes no fields; `{}` (what the dashboard sends) is accepted. */
const EmptyBodySchema = z.strictObject({});

export function registerPaperRoutes(app: FastifyInstance, ctx: RouteContext): void {
  const SettingsBodySchema = settingsBodySchema(ctx.config.feeds.notionalUsd);

  app.get('/api/paper/state', (request): PaperStateWire => {
    const chain = chainFromQuery(ctx, request.query);
    return paperStateToWire(ctx.orchestrator.runtime(chain).paperState());
  });

  app.get('/api/paper/trades', (request): PaperTradesWire => {
    const query = validate(TradesQuerySchema, request.query ?? {}, 'query');
    const chain = query.chain ?? ctx.orchestrator.activeChain();
    const limit = Math.min(MAX_TRADES_LIMIT, query.limit ?? DEFAULT_TRADES_LIMIT);
    return ctx.orchestrator.runtime(chain).trades(limit).map(paperTradeToWire);
  });

  app.put('/api/paper/settings', (request): PaperSettingsWire => {
    const chain = chainFromQuery(ctx, request.query);
    const patch = validate(SettingsBodySchema, request.body ?? {}, 'body');
    return ctx.orchestrator.runtime(chain).updateSettings(patch);
  });

  app.post('/api/paper/reset', (request): PaperStateWire => {
    const chain = chainFromQuery(ctx, request.query);
    if (request.body !== undefined && request.body !== null) {
      validate(EmptyBodySchema, request.body, 'body');
    }
    return paperStateToWire(ctx.orchestrator.runtime(chain).resetPaper());
  });
}
