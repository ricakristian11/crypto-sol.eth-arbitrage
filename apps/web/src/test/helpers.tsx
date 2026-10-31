/**
 * Test helpers: a store pre-filled from fixtures, a provider-wrapped render, and a `fetch` stub
 * that routes by pathname and records every call (no network in tests, AGENTS.md invariant 6).
 */
import type { ReactElement } from 'react';
import { render } from '@testing-library/react';
import type { RenderResult } from '@testing-library/react';
import { vi } from 'vitest';
import type { Chain } from '@arb/core';
import type { WsEnvelope } from '@arb/core/wire';
import type { AppState, Store } from '../state/store.js';
import { StoreContext, createStore, initialState } from '../state/store.js';
import {
  ETHEREUM_QUOTES,
  FEEDS,
  OPPORTUNITY,
  PAPER_STATE,
  PATTERN,
  SIGNALS,
  SOLANA_QUOTES,
  T0,
  config,
} from '../__fixtures__/wire.js';

export function snapshotEnvelope(chain: Chain): WsEnvelope {
  return {
    type: 'snapshot',
    chain,
    ts: T0,
    payload: {
      quotes: chain === 'solana' ? SOLANA_QUOTES : ETHEREUM_QUOTES,
      opportunities: chain === 'solana' ? [OPPORTUNITY] : [],
      paperState: { ...PAPER_STATE, chain },
      feeds: FEEDS.map((f) => ({ ...f, chain })),
      patterns: chain === 'solana' ? [PATTERN] : [],
      signals: { ...SIGNALS, chain },
    },
  };
}

/** A store with config loaded and both chains filled from the fixtures. */
export function fixtureStore(overrides: Partial<AppState> = {}): Store {
  const store = createStore({ ...initialState('solana'), ...overrides });
  if (overrides.config === undefined) store.dispatch({ type: 'config', config: config() });
  store.dispatch({ type: 'envelope', envelope: snapshotEnvelope('solana') });
  store.dispatch({ type: 'envelope', envelope: snapshotEnvelope('ethereum') });
  return store;
}

export function renderWithStore(ui: ReactElement, store: Store = fixtureStore()): RenderResult {
  return render(<StoreContext.Provider value={store}>{ui}</StoreContext.Provider>);
}

export interface RecordedCall {
  url: string;
  method: string;
  body: unknown;
}

export type Route = (call: RecordedCall) => unknown;

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/**
 * Installs a `fetch` stub. `routes` maps a pathname to the JSON body (or a `Response`) to return;
 * unknown paths get a 404 with the API's error envelope.
 */
export function stubFetch(routes: Record<string, unknown>): { calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const pathname = new URL(url, 'http://localhost').pathname;
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
    const call: RecordedCall = { url, method: init?.method ?? 'GET', body };
    calls.push(call);
    const route = routes[pathname];
    if (route === undefined) {
      return jsonResponse(
        { error: { code: 'not_found', message: `no route for ${pathname}` } },
        404,
      );
    }
    const result = typeof route === 'function' ? (route as Route)(call) : route;
    const resolved: unknown = await Promise.resolve(result);
    return resolved instanceof Response ? resolved : jsonResponse(resolved);
  });
  vi.stubGlobal('fetch', fetchMock);
  return { calls };
}
