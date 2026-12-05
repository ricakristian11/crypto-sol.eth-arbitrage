/**
 * Typed fetch helpers for every REST endpoint in ARCHITECTURE §6. Every response is validated with
 * the wire zod schemas; failures (network, HTTP status, shape) come back as `ApiResult` errors and
 * are surfaced in the UI, never thrown and never logged to the console.
 */
import type { Chain } from '@arb/core';
import type {
  ChainWire,
  HealthWire,
  ModelsWire,
  OpportunityViewWire,
  PaperSettingsPatchWire,
  PaperStateWire,
  PaperTradesWire,
  PatternWire,
  PricesWire,
  PublicConfigWire,
  SignalsWire,
} from '@arb/core/wire';
import {
  ChainWireSchema,
  HealthWireSchema,
  ModelsWireSchema,
  OpportunityViewWireSchema,
  PaperStateWireSchema,
  PaperTradesWireSchema,
  PatternWireSchema,
  PricesWireSchema,
  PublicConfigWireSchema,
  SignalsWireSchema,
} from '@arb/core/wire';
import type { MineUsage } from './store.js';

export interface ApiError {
  status: number | null;
  message: string;
}

export type ApiResult<T> = { ok: true; data: T } | { ok: false; error: ApiError };

interface IssueLike {
  path: readonly PropertyKey[];
  message: string;
}

type SafeParseLike<T> =
  { success: true; data: T } | { success: false; error: { issues: readonly IssueLike[] } };

/** Structural subset of a zod schema: lets the wire schemas be used without importing zod here. */
export interface Parser<T> {
  safeParse: (input: unknown) => SafeParseLike<T>;
}

/** For mutations whose response body we do not consume: the caller re-fetches the resource. */
const acceptAny: Parser<unknown> = { safeParse: (input) => ({ success: true, data: input }) };

function fail<T>(status: number | null, message: string): ApiResult<T> {
  return { ok: false, error: { status, message } };
}

function messageOf(e: unknown): string {
  if (e instanceof Error) return e.message;
  return typeof e === 'string' ? e : 'unknown error';
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** `{ error: { code, message } }` (SECURITY §3.4), `{ error: 'text' }` or `{ message }`. */
export function errorMessageFrom(json: unknown): string | null {
  if (!isRecord(json)) return null;
  const err = json.error;
  if (typeof err === 'string' && err !== '') return err;
  if (isRecord(err)) {
    const msg = err.message;
    const code = err.code;
    if (typeof msg === 'string' && msg !== '') {
      return typeof code === 'string' && code !== '' ? `${code}: ${msg}` : msg;
    }
    if (typeof code === 'string' && code !== '') return code;
  }
  const message = json.message;
  return typeof message === 'string' && message !== '' ? message : null;
}

function issueText(issues: readonly IssueLike[]): string {
  const first = issues[0];
  if (first === undefined) return 'invalid payload';
  const path = first.path.map(String).join('.');
  return path === '' ? first.message : `${path}: ${first.message}`;
}

export interface RequestInitLike {
  method?: 'GET' | 'PUT' | 'POST' | 'DELETE';
  body?: unknown;
  signal?: AbortSignal;
  /**
   * Non-2xx statuses whose body may still be the resource: it is used when it passes the parser,
   * otherwise the response is the HTTP error it looks like.
   */
  payloadStatuses?: readonly number[];
}

export async function request<T>(
  path: string,
  parser: Parser<T>,
  init: RequestInitLike = {},
): Promise<ApiResult<T>> {
  let res: Response;
  try {
    const headers: Record<string, string> = { accept: 'application/json' };
    const hasBody = init.body !== undefined;
    if (hasBody) headers['content-type'] = 'application/json';
    res = await fetch(path, {
      method: init.method ?? 'GET',
      headers,
      body: hasBody ? JSON.stringify(init.body) : undefined,
      signal: init.signal,
    });
  } catch (e) {
    return fail(null, `Network error: ${messageOf(e)}`);
  }
  let text: string;
  try {
    text = await res.text();
  } catch (e) {
    return fail(res.status, `Could not read response: ${messageOf(e)}`);
  }
  let json: unknown;
  if (text !== '') {
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
      if (res.ok) return fail(res.status, `Non-JSON response from ${path}`);
    }
  }
  if (!res.ok) {
    if (init.payloadStatuses?.includes(res.status) === true) {
      const payload = parser.safeParse(json);
      if (payload.success) return { ok: true, data: payload.data };
    }
    return fail(res.status, errorMessageFrom(json) ?? `HTTP ${String(res.status)} from ${path}`);
  }
  const parsed = parser.safeParse(json);
  if (!parsed.success) {
    return fail(res.status, `Unexpected response from ${path} (${issueText(parsed.error.issues)})`);
  }
  return { ok: true, data: parsed.data };
}

function withChain(path: string, chain: Chain, extra: Record<string, string> = {}): string {
  const params = new URLSearchParams({ chain, ...extra });
  return `${path}?${params.toString()}`;
}

// ---- endpoints ----

/**
 * The API answers 503 with the full report (`ok: false`) when a chain's tick loop has stalled, so
 * the container is replaced. That is still a health report: the dashboard keeps showing the feed
 * statuses it carries instead of an "HTTP 503" error.
 */
export const getHealth = (signal?: AbortSignal): Promise<ApiResult<HealthWire>> =>
  request('/api/health', HealthWireSchema, { signal, payloadStatuses: [503] });

export const getConfig = (signal?: AbortSignal): Promise<ApiResult<PublicConfigWire>> =>
  request('/api/config', PublicConfigWireSchema, { signal });

export const getChain = (): Promise<ApiResult<ChainWire>> => request('/api/chain', ChainWireSchema);

export const putChain = (chain: Chain): Promise<ApiResult<ChainWire>> =>
  request('/api/chain', ChainWireSchema, { method: 'PUT', body: { chain } });

export const getPrices = (chain: Chain, signal?: AbortSignal): Promise<ApiResult<PricesWire>> =>
  request(withChain('/api/prices', chain), PricesWireSchema, { signal });

const OpportunitiesSchema = OpportunityViewWireSchema.array();
export const getOpportunities = (
  chain: Chain,
  signal?: AbortSignal,
): Promise<ApiResult<OpportunityViewWire[]>> =>
  request(withChain('/api/opportunities', chain), OpportunitiesSchema, { signal });

export const getPaperState = (
  chain: Chain,
  signal?: AbortSignal,
): Promise<ApiResult<PaperStateWire>> =>
  request(withChain('/api/paper/state', chain), PaperStateWireSchema, { signal });

export const getPaperTrades = (
  chain: Chain,
  limit = 200,
  signal?: AbortSignal,
): Promise<ApiResult<PaperTradesWire>> =>
  request(withChain('/api/paper/trades', chain, { limit: String(limit) }), PaperTradesWireSchema, {
    signal,
  });

export const putPaperSettings = (
  chain: Chain,
  patch: PaperSettingsPatchWire,
): Promise<ApiResult<unknown>> =>
  request(withChain('/api/paper/settings', chain), acceptAny, { method: 'PUT', body: patch });

export const postPaperReset = (chain: Chain): Promise<ApiResult<unknown>> =>
  request(withChain('/api/paper/reset', chain), acceptAny, { method: 'POST', body: {} });

export const getSignals = (chain: Chain, signal?: AbortSignal): Promise<ApiResult<SignalsWire>> =>
  request(withChain('/api/signals', chain), SignalsWireSchema, { signal });

const PatternsSchema = PatternWireSchema.array();
export const getPatterns = (
  chain: Chain,
  signal?: AbortSignal,
): Promise<ApiResult<PatternWire[]>> =>
  request(withChain('/api/patterns', chain), PatternsSchema, { signal });

export const putPattern = (
  chain: Chain,
  id: string,
  active: boolean,
): Promise<ApiResult<unknown>> =>
  request(withChain(`/api/patterns/${encodeURIComponent(id)}`, chain), acceptAny, {
    method: 'PUT',
    body: { active },
  });

export const getModels = (signal?: AbortSignal): Promise<ApiResult<ModelsWire>> =>
  request('/api/models', ModelsWireSchema, { signal });

export const putSelectedModel = (model: string): Promise<ApiResult<unknown>> =>
  request('/api/models/selected', acceptAny, { method: 'PUT', body: { model } });

// ---- POST /api/patterns/mine ----

/**
 * The mine response has no wire schema in `@arb/core/wire` (only the stored patterns do), so it is
 * read defensively: the pattern list is validated with `PatternWireSchema`, the rest (refusal,
 * trials evaluated, usage/cost) is picked from the common field spellings when present.
 */
export interface MineResult {
  patterns: PatternWire[];
  refusal: string | null;
  trialsEvaluated: number | null;
  usage: MineUsage | null;
  model: string | null;
}

function pickNumber(rec: Record<string, unknown>, keys: readonly string[]): number | null {
  for (const k of keys) {
    const v = rec[k];
    if (typeof v === 'number' && Number.isFinite(v)) return v;
  }
  return null;
}

function pickString(rec: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const k of keys) {
    const v = rec[k];
    if (typeof v === 'string' && v !== '') return v;
  }
  return null;
}

const DEFAULT_REFUSAL = 'The model declined to propose rules for this digest.';

function refusalFrom(rec: Record<string, unknown>): string | null {
  const r = rec.refusal;
  if (typeof r === 'string' && r !== '') return r;
  if (r === true) return DEFAULT_REFUSAL;
  if (isRecord(r)) return pickString(r, ['message', 'reason', 'text']) ?? DEFAULT_REFUSAL;
  if (rec.refused === true) return pickString(rec, ['reason', 'message']) ?? DEFAULT_REFUSAL;
  const stop = rec.stopReason ?? rec.stop_reason;
  if (stop === 'refusal') return DEFAULT_REFUSAL;
  return null;
}

function usageFrom(rec: Record<string, unknown>): MineUsage | null {
  const u = rec.usage;
  const cost = rec.cost;
  const usageRec = isRecord(u) ? u : null;
  const costRec = isRecord(cost) ? cost : null;
  const inputTokens = usageRec ? pickNumber(usageRec, ['inputTokens', 'input_tokens']) : null;
  const outputTokens = usageRec ? pickNumber(usageRec, ['outputTokens', 'output_tokens']) : null;
  const costUsd =
    (usageRec ? pickNumber(usageRec, ['costUsd', 'cost_usd', 'usd']) : null) ??
    (costRec ? pickNumber(costRec, ['usd', 'costUsd', 'total', 'totalUsd']) : null) ??
    pickNumber(rec, ['costUsd', 'cost_usd']) ??
    (typeof cost === 'number' && Number.isFinite(cost) ? cost : null);
  if (inputTokens === null && outputTokens === null && costUsd === null) return null;
  return { inputTokens, outputTokens, costUsd };
}

export function parseMineResult(json: unknown): MineResult {
  const empty: MineResult = {
    patterns: [],
    refusal: null,
    trialsEvaluated: null,
    usage: null,
    model: null,
  };
  if (Array.isArray(json)) {
    const parsed = PatternsSchema.safeParse(json);
    return parsed.success ? { ...empty, patterns: parsed.data } : empty;
  }
  if (!isRecord(json)) return empty;
  let patterns: PatternWire[] = [];
  for (const key of ['patterns', 'rules', 'candidates']) {
    const list = json[key];
    if (Array.isArray(list)) {
      const parsed = PatternsSchema.safeParse(list);
      if (parsed.success) {
        patterns = parsed.data;
        break;
      }
      // Keep the valid entries of a partially valid list rather than dropping everything.
      patterns = list.flatMap((item) => {
        const one = PatternWireSchema.safeParse(item);
        return one.success ? [one.data] : [];
      });
      break;
    }
  }
  const source = isRecord(json.source) ? json.source : null;
  return {
    patterns,
    refusal: refusalFrom(json),
    trialsEvaluated: pickNumber(json, ['trialsEvaluated', 'trials_evaluated', 'trials']),
    usage: usageFrom(json),
    model: pickString(json, ['model']) ?? (source ? pickString(source, ['model']) : null),
  };
}

const mineParser: Parser<MineResult> = {
  safeParse: (input) => ({ success: true, data: parseMineResult(input) }),
};

export const postMine = (chain: Chain, model?: string): Promise<ApiResult<MineResult>> =>
  request(withChain('/api/patterns/mine', chain), mineParser, {
    method: 'POST',
    body: model === undefined ? {} : { model },
  });
