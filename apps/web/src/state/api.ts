/**
 * Typed fetch helpers for every REST endpoint in ARCHITECTURE §6. Every response is validated with
 * the wire zod schemas; failures (network, HTTP status, shape) come back as `ApiResult` errors and
 * are surfaced in the UI, never thrown and never logged to the console.
 */
import type { Chain } from '@arb/core';
import type {
  ChainWire,
  HealthWire,
  MineResponseWire,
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
  MineResponseWireSchema,
  ModelsWireSchema,
  OpportunityViewWireSchema,
  PaperStateWireSchema,
  PaperTradesWireSchema,
  PatternWireSchema,
  PricesWireSchema,
  PublicConfigWireSchema,
  SignalsWireSchema,
} from '@arb/core/wire';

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
 * Validated with `MineResponseWireSchema` like every other endpoint: a response that drifts from
 * the contract (a renamed field, a pattern that fails `PatternWireSchema`) comes back as an
 * "Unexpected response" error and is shown as a failed run, never as an empty successful one.
 */
export const postMine = (chain: Chain, model?: string): Promise<ApiResult<MineResponseWire>> =>
  request(withChain('/api/patterns/mine', chain), MineResponseWireSchema, {
    method: 'POST',
    body: model === undefined ? {} : { model },
  });
