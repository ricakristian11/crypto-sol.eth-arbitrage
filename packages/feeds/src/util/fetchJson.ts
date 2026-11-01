import type { ZodType } from 'zod';
import { FeedHttpError, FeedParseError, FeedTimeoutError, FeedUrlError } from '../errors.js';
import { systemClock, type Clock } from '../types.js';
import { safeJsonParse } from './json.js';

export const DEFAULT_FETCH_TIMEOUT_MS = 10_000;
export const DEFAULT_FETCH_MAX_BYTES = 1_048_576;

export interface FetchInit {
  method: 'GET';
  headers: Record<string, string>;
  signal: AbortSignal;
  redirect: 'error';
}

/** Narrow fetch signature so tests can pass a fake without touching the network. */
export type FetchLike = (url: string, init: FetchInit) => Promise<Response>;

export interface FetchJsonOptions {
  /** Hosts the URL may point to (exact, lower-case). Required: there is no default allow-list. */
  allowedHosts: readonly string[];
  fetch?: FetchLike;
  clock?: Clock;
  timeoutMs?: number;
  maxBytes?: number;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

/**
 * SECURITY.md §3.1: outbound REST calls go to `https:` URLs whose host is in the caller's allow-list.
 * Userinfo in the URL is rejected (provider keys belong in headers, not URLs that end up in logs).
 */
export function assertAllowedUrl(
  url: string,
  allowedHosts: readonly string[],
  protocols: readonly string[] = ['https:'],
): URL {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    // The value is withheld on purpose: a malformed RPC URL may still carry a provider key.
    throw new FeedUrlError('invalid URL');
  }
  if (!protocols.includes(parsed.protocol)) {
    throw new FeedUrlError(
      `only ${protocols.join('/')} URLs are allowed, got '${parsed.protocol}'`,
    );
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new FeedUrlError('URL must not contain credentials');
  }
  const host = parsed.hostname.toLowerCase();
  if (!allowedHosts.some((h) => h.toLowerCase() === host)) {
    throw new FeedUrlError(`host '${host}' is not in the outbound allow-list`);
  }
  return parsed;
}

const defaultFetch: FetchLike = (url, init) => globalThis.fetch(url, init);

interface ChunkReadResult {
  done: boolean;
  value?: Uint8Array;
}

/** Reads the body as text while enforcing `maxBytes`; aborts the stream when exceeded. */
export async function readBodyLimited(response: Response, maxBytes: number): Promise<string> {
  const declared = Number(response.headers.get('content-length') ?? '0');
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new FeedTimeoutError(`response larger than ${String(maxBytes)} bytes`);
  }
  if (response.body === null) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  for (;;) {
    const { done, value } = (await reader.read()) as ChunkReadResult;
    if (done || value === undefined) break;
    received += value.byteLength;
    if (received > maxBytes) {
      await reader.cancel();
      throw new FeedTimeoutError(`response larger than ${String(maxBytes)} bytes`);
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

/**
 * GET `url`, enforce timeout and body-size caps, parse JSON safely and validate with `schema`.
 * Throws FeedUrlError / FeedHttpError / FeedTimeoutError / FeedParseError. Callers wrap it in
 * `withRetry` and a `RateLimiter`.
 */
export async function fetchJson<T>(
  url: string,
  schema: ZodType<T>,
  options: FetchJsonOptions,
): Promise<T> {
  const target = assertAllowedUrl(url, options.allowedHosts);
  const fetchFn = options.fetch ?? defaultFetch;
  const clock = options.clock ?? systemClock;
  const timeoutMs = options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? DEFAULT_FETCH_MAX_BYTES;
  const controller = new AbortController();
  let timedOut = false;
  const timer = clock.setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onOuterAbort = (): void => {
    controller.abort();
  };
  options.signal?.addEventListener('abort', onOuterAbort, { once: true });
  try {
    let response: Response;
    try {
      response = await fetchFn(target.toString(), {
        method: 'GET',
        headers: { accept: 'application/json', ...(options.headers ?? {}) },
        signal: controller.signal,
        redirect: 'error',
      });
    } catch (error) {
      if (timedOut) throw new FeedTimeoutError(`timeout after ${String(timeoutMs)} ms`);
      throw error;
    }
    if (!response.ok) {
      throw new FeedHttpError(response.status, target.origin + target.pathname);
    }
    let text: string;
    try {
      text = await readBodyLimited(response, maxBytes);
    } catch (error) {
      if (timedOut) throw new FeedTimeoutError(`timeout after ${String(timeoutMs)} ms`);
      throw error;
    }
    const raw = safeJsonParse(text);
    const parsed = schema.safeParse(raw);
    if (!parsed.success) {
      const issues = parsed.error.issues
        .slice(0, 5)
        .map((i) => `${i.path.map(String).join('.')}: ${i.message}`)
        .join('; ');
      throw new FeedParseError(`response from ${target.hostname} failed validation: ${issues}`);
    }
    return parsed.data;
  } finally {
    clock.clearTimeout(timer);
    options.signal?.removeEventListener('abort', onOuterAbort);
  }
}
