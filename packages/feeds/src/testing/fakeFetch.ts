import type { FetchInit, FetchLike } from '../util/fetchJson.js';

export interface FakeFetchCall {
  url: URL;
  init: FetchInit;
}

export type FakeRoute = (url: URL, init: FetchInit) => Response | Promise<Response>;

export interface FakeFetch {
  fetch: FetchLike;
  calls: FakeFetchCall[];
  /** Replaces the handler for a path prefix (`/swap/v1/quote`) or a full URL string. */
  route(match: string, handler: FakeRoute): void;
}

/** JSON Response helper for fake routes. */
export function jsonResponse(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

/**
 * Minimal fetch double: routes are matched by exact URL, then by `host + path` prefix, then by path
 * prefix. Unmatched URLs reject, so a test cannot reach the network by accident.
 */
export function createFakeFetch(initial: Record<string, FakeRoute> = {}): FakeFetch {
  const routes = new Map<string, FakeRoute>(Object.entries(initial));
  const calls: FakeFetchCall[] = [];
  const find = (url: URL): FakeRoute | undefined => {
    const exact = routes.get(url.toString());
    if (exact !== undefined) return exact;
    const hostPath = `${url.host}${url.pathname}`;
    for (const [key, handler] of routes) {
      if (hostPath.startsWith(key) || url.pathname.startsWith(key)) return handler;
    }
    return undefined;
  };
  const fetch: FetchLike = async (rawUrl, init) => {
    const url = new URL(rawUrl);
    calls.push({ url, init });
    const handler = find(url);
    if (handler === undefined) throw new Error(`fake fetch: no route for ${url.toString()}`);
    return handler(url, init);
  };
  return {
    fetch,
    calls,
    route: (match, handler) => {
      routes.set(match, handler);
    },
  };
}
