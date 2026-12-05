import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Chain } from '@arb/core';
import type { WsEnvelope } from '@arb/core/wire';
import {
  CANDIDATE_PATTERN,
  LIVE_FEEDS,
  MODELS,
  PAPER_STATE,
  PATTERN,
  PROD_CONFIG,
  SIGNALS,
  SOLANA_QUOTES,
  T0,
  TRADE,
  config,
  health,
  mineResponse,
  quote,
} from '../__fixtures__/wire.js';
import { fixtureStore, jsonResponse, stubFetch } from '../test/helpers.js';
import {
  bootstrap,
  ensureConfig,
  mine,
  receiveEnvelope,
  refreshChain,
  refreshHealth,
  resetPaper,
} from './actions.js';
import { createStore, dataSourceFor } from './store.js';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('refreshChain', () => {
  it('stamps REST-sourced price rows with server time, not the browser clock', async () => {
    // The browser clock is 30 s ahead of the server: with Date.now() stamps every later WS tick
    // would be "out of order" and dropped until server time caught up (chart frozen on reconnect).
    vi.useFakeTimers({ now: T0 + 31_000, toFake: ['Date'] });
    const serverTs = T0 + 2_000;
    stubFetch({
      '/api/prices': [
        quote('raydium', 190, { ts: serverTs }),
        quote('orca', 191, { ts: T0 + 1_500 }),
      ],
      '/api/opportunities': [],
      '/api/paper/state': PAPER_STATE,
      '/api/paper/trades': [],
      '/api/signals': SIGNALS,
      '/api/patterns': [],
    });
    const store = fixtureStore();
    expect(store.getState().chains.solana.priceHistory.map((r) => r.ts)).toEqual([T0]);
    await refreshChain(store, 'solana');
    const rows = store.getState().chains.solana.priceHistory;
    expect(rows.map((r) => r.ts)).toEqual([T0, serverTs]);
    expect(rows[1]?.mids).toEqual({ raydium: 190, orca: 191 });
    // A WS tick that arrives after the reconnect, stamped between the two, is kept.
    store.dispatch({
      type: 'envelope',
      envelope: { type: 'quotes', chain: 'solana', ts: T0 + 3_000, payload: SOLANA_QUOTES },
    });
    expect(store.getState().chains.solana.priceHistory).toHaveLength(3);
  });
});

const CHAIN_ROUTES = {
  '/api/prices': SOLANA_QUOTES,
  '/api/opportunities': [],
  '/api/paper/state': PAPER_STATE,
  '/api/paper/trades': [],
  '/api/signals': SIGNALS,
  '/api/patterns': [],
};

const pathsOf = (calls: readonly { url: string }[]): string[] =>
  calls.map((c) => c.url.split('?')[0] ?? c.url);
const chainsOf = (calls: readonly { url: string }[]): string[] => [
  ...new Set(
    calls.flatMap((c) => {
      const chain = new URL(c.url, 'http://localhost').searchParams.get('chain');
      return chain === null ? [] : [chain];
    }),
  ),
];

describe('bootstrap', () => {
  it("selects the server's active chain before loading the chain view", async () => {
    const { calls } = stubFetch({
      ...CHAIN_ROUTES,
      '/api/config': config({ activeChain: 'ethereum' }),
      '/api/health': health(),
      '/api/models': MODELS,
    });
    const store = createStore();
    expect(store.getState().chain).toBe('solana');
    await bootstrap(store);
    const state = store.getState();
    expect(state.chain).toBe('ethereum');
    expect(state.config?.activeChain).toBe('ethereum');
    expect(state.health?.env).toBe('dev');
    expect(state.models).toEqual(MODELS);
    // Config and health first, then the models, then one request per chain-scoped endpoint.
    expect(pathsOf(calls).slice(0, 3).sort()).toEqual([
      '/api/config',
      '/api/health',
      '/api/models',
    ]);
    expect(pathsOf(calls).slice(3).sort()).toEqual(Object.keys(CHAIN_ROUTES).sort());
    // Only the active chain is loaded: selecting it after the refresh would have fetched Solana.
    expect(chainsOf(calls)).toEqual(['ethereum']);
    expect(Object.keys(state.chains.ethereum.quotes)).not.toEqual([]);
    expect(state.chains.solana.quotes).toEqual({});
    expect(state.errors).toEqual([]);
  });

  it('asks for neither models nor patterns when the LLM is disabled (prod)', async () => {
    const { calls } = stubFetch({
      ...CHAIN_ROUTES,
      '/api/config': PROD_CONFIG,
      '/api/health': health({ env: 'prod' }),
    });
    const store = createStore();
    await bootstrap(store);
    expect(pathsOf(calls)).not.toContain('/api/models');
    expect(pathsOf(calls)).not.toContain('/api/patterns');
    expect(store.getState().chains.solana.paperState).toEqual(PAPER_STATE);
    expect(store.getState().errors).toEqual([]);
  });

  it('still loads health and the chain view when the config request fails', async () => {
    const { calls } = stubFetch({
      ...CHAIN_ROUTES,
      '/api/config': () => new Response('proxy error', { status: 500 }),
      '/api/health': health(),
    });
    const store = createStore();
    await bootstrap(store);
    const state = store.getState();
    expect(state.config).toBeNull();
    expect(state.errors.map((e) => `${e.source}: ${e.message}`)).toEqual([
      'GET /api/config: HTTP 500 from /api/config',
    ]);
    expect(state.health?.env).toBe('dev');
    expect(state.chain).toBe('solana');
    expect(chainsOf(calls)).toEqual(['solana']);
    expect(Object.keys(state.chains.solana.quotes).sort()).toEqual(['binance', 'orca', 'raydium']);
    expect(state.chains.solana.paperState).toEqual(PAPER_STATE);
  });
});

describe('receiveEnvelope', () => {
  const chainChanged = (chain: Chain): WsEnvelope => ({
    type: 'chain_changed',
    chain,
    ts: T0,
    payload: { chain },
  });

  it("follows another client's chain switch: re-hello and a REST refresh of the new chain", async () => {
    const { calls } = stubFetch(CHAIN_ROUTES);
    const store = fixtureStore();
    const socket = { setChain: vi.fn<(chain: Chain) => void>() };
    await receiveEnvelope(store, chainChanged('ethereum'), socket);
    expect(store.getState().chain).toBe('ethereum');
    expect(socket.setChain).toHaveBeenCalledExactlyOnceWith('ethereum');
    expect(pathsOf(calls).sort()).toEqual(Object.keys(CHAIN_ROUTES).sort());
    expect(chainsOf(calls)).toEqual(['ethereum']);
  });

  it('does nothing more for the echo of its own switch or for any other envelope', async () => {
    const { calls } = stubFetch(CHAIN_ROUTES);
    const store = fixtureStore();
    const socket = { setChain: vi.fn<(chain: Chain) => void>() };
    await receiveEnvelope(store, chainChanged('solana'), socket);
    const tick = SOLANA_QUOTES.map((q) => ({ ...q, mid: q.mid + 1, ts: T0 + 1000 }));
    await receiveEnvelope(
      store,
      { type: 'quotes', chain: 'solana', ts: T0 + 1000, payload: tick },
      socket,
    );
    expect(store.getState().chain).toBe('solana');
    expect(store.getState().chains.solana.quotes.raydium?.mid).toBe(186.2);
    expect(socket.setChain).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });
});

describe('ensureConfig', () => {
  it('loads a config that failed at bootstrap, follows its chain and loads the models', async () => {
    // Vite is up before the API in `pnpm dev`: the first /api/config is answered by the proxy.
    let configRequests = 0;
    const { calls } = stubFetch({
      ...CHAIN_ROUTES,
      '/api/health': health(),
      '/api/models': MODELS,
      '/api/config': () => {
        configRequests += 1;
        return configRequests === 1
          ? new Response('proxy error', { status: 500 })
          : config({ activeChain: 'ethereum' });
      },
    });
    const store = createStore();
    await bootstrap(store);
    expect(store.getState().config).toBeNull();
    expect(store.getState().models).toBeNull();
    expect(store.getState().errors.map((e) => e.source)).toEqual(['GET /api/config']);

    const socket = { setChain: vi.fn<(chain: Chain) => void>() };
    const before = calls.length;
    await ensureConfig(store, socket);
    const state = store.getState();
    expect(state.config?.llm.enabled).toBe(true);
    expect(state.models).toEqual(MODELS);
    // The server's active chain is applied late, exactly as bootstrap would have applied it.
    expect(state.chain).toBe('ethereum');
    expect(socket.setChain).toHaveBeenCalledExactlyOnceWith('ethereum');
    const later = calls.slice(before).map((c) => c.url);
    expect(later).toContain('/api/config');
    expect(later).toContain('/api/models');
    expect(later).toContain('/api/prices?chain=ethereum');

    // Loaded: nothing more to do.
    const settled = calls.length;
    await ensureConfig(store, socket);
    expect(calls).toHaveLength(settled);
  });

  it('leaves the state alone and reports the error while the config still fails', async () => {
    const { calls } = stubFetch({
      '/api/config': () => new Response('proxy error', { status: 500 }),
    });
    const store = createStore();
    await ensureConfig(store);
    expect(calls.map((c) => c.url)).toEqual(['/api/config']);
    expect(store.getState().config).toBeNull();
    expect(store.getState().chain).toBe('solana');
    expect(store.getState().errors.map((e) => e.source)).toEqual(['GET /api/config']);
  });
});

describe('refreshChain racing a ledger reset', () => {
  it('drops a paper state and trade list that were requested before the reset', async () => {
    // REST fallback polling: the poll goes out, the user resets the ledger, the poll comes back.
    const release: (() => void)[] = [];
    const held = (body: unknown) => (): Promise<unknown> =>
      new Promise((resolve) => {
        release.push(() => {
          resolve(body);
        });
      });
    stubFetch({
      '/api/prices': SOLANA_QUOTES,
      '/api/opportunities': [],
      '/api/paper/state': held(PAPER_STATE),
      '/api/paper/trades': held(PAPER_STATE.lastTrades),
      '/api/signals': SIGNALS,
      '/api/patterns': [],
    });
    const store = fixtureStore();
    expect(store.getState().chains.solana.trades).toHaveLength(3);
    const poll = refreshChain(store, 'solana');
    await vi.waitFor(() => {
      expect(release).toHaveLength(2);
    });
    // What resetPaper does once POST /api/paper/reset has answered.
    store.dispatch({ type: 'clear_trades', chain: 'solana' });
    const fresh = {
      ...PAPER_STATE,
      metrics: { ...PAPER_STATE.metrics, trades: 0, wins: 0, losses: 0 },
      lastTrades: [],
    };
    store.dispatch({
      type: 'envelope',
      envelope: { type: 'paper_state', chain: 'solana', ts: T0 + 9000, payload: fresh },
    });
    for (const fn of release) fn();
    await poll;
    expect(store.getState().chains.solana.trades).toEqual([]);
    expect(store.getState().chains.solana.paperState).toBe(fresh);
    expect(store.getState().errors).toEqual([]);
  });
});

describe('refreshHealth', () => {
  it('shows the state of a 503 health response instead of only raising an error', async () => {
    // /api/health answers 503 with its usual body when a chain stops ticking.
    const down = LIVE_FEEDS.map((f) => ({ ...f, health: 'down' as const }));
    const unhealthy = health({
      ok: false,
      ts: T0 + 15_000,
      chains: {
        solana: { source: 'down', feeds: down },
        ethereum: { source: 'simulated', feeds: [] },
      },
    });
    stubFetch({ '/api/health': () => jsonResponse(unhealthy, 503) });
    const store = fixtureStore();
    expect(dataSourceFor(store.getState())).toBe('simulated');
    await refreshHealth(store);
    expect(store.getState().health).toEqual(unhealthy);
    expect(store.getState().chains.solana.feeds).toEqual(down);
    expect(dataSourceFor(store.getState())).toBe('down');
    expect(store.getState().errors).toEqual([]);
  });

  it('surfaces a health request that fails outright', async () => {
    stubFetch({ '/api/health': () => new Response('bad gateway', { status: 502 }) });
    const store = fixtureStore();
    await refreshHealth(store);
    expect(store.getState().health).toBeNull();
    expect(store.getState().errors.map((e) => `${e.source}: ${e.message}`)).toEqual([
      'GET /api/health: HTTP 502 from /api/health',
    ]);
  });
});

describe('resetPaper', () => {
  it('clears the client ledger before refreshing, so the old epoch never mixes with the new', async () => {
    const { calls } = stubFetch({
      '/api/paper/reset': {},
      '/api/prices': [],
      '/api/opportunities': [],
      '/api/paper/state': { ...PAPER_STATE, lastTrades: [] },
      '/api/paper/trades': [],
      '/api/signals': SIGNALS,
      '/api/patterns': [],
    });
    const store = fixtureStore();
    store.dispatch({ type: 'trades', chain: 'solana', trades: [TRADE] });
    expect(store.getState().chains.solana.trades.length).toBeGreaterThan(0);
    await resetPaper(store, 'solana');
    expect(calls[0]?.url).toBe('/api/paper/reset?chain=solana');
    expect(store.getState().chains.solana.trades).toEqual([]);
    expect(store.getState().pending.reset).toBe(false);
  });
});

describe('mine', () => {
  it('maps the validated response to the last-run summary and reloads the patterns', async () => {
    vi.useFakeTimers({ now: T0 + 5_000, toFake: ['Date'] });
    stubFetch({
      '/api/patterns/mine': mineResponse({
        model: 'claude-haiku-5-5',
        requestedModel: 'claude-opus-5-5',
        patterns: [PATTERN, CANDIDATE_PATTERN],
        trialsEvaluated: 17,
      }),
      '/api/patterns': [PATTERN, CANDIDATE_PATTERN],
    });
    const store = fixtureStore();
    await mine(store, 'solana', 'claude-opus-5-5');
    expect(store.getState().lastMineRun).toEqual({
      ts: T0 + 5_000,
      model: 'claude-haiku-5-5',
      refusal: null,
      trialsEvaluated: 17,
      usage: { inputTokens: 1200, outputTokens: 300, costUsd: 0.0123 },
      patternCount: 2,
      error: null,
    });
    expect(store.getState().chains.solana.patterns).toHaveLength(2);
    expect(store.getState().pending.mining).toBe(false);
  });

  it('shows the refusal text of a declined run', async () => {
    stubFetch({
      '/api/patterns/mine': mineResponse({
        patterns: [],
        refused: { category: 'cyber', explanation: 'not allowed' },
        refusal: 'cyber: not allowed',
      }),
      '/api/patterns': [],
    });
    const store = fixtureStore();
    await mine(store, 'solana');
    expect(store.getState().lastMineRun?.refusal).toBe('cyber: not allowed');
    expect(store.getState().lastMineRun?.patternCount).toBe(0);
  });

  it('reports a response that breaks the contract as a failed run', async () => {
    const { calls } = stubFetch({ '/api/patterns/mine': () => jsonResponse({ patterns: 'oops' }) });
    const store = fixtureStore();
    const before = store.getState().chains.solana.patterns;
    await mine(store, 'solana');
    const run = store.getState().lastMineRun;
    expect(run?.error).toMatch(/^Unexpected response from \/api\/patterns\/mine/);
    expect(run?.patternCount).toBe(0);
    expect(store.getState().errors.map((e) => e.source)).toEqual(['POST /api/patterns/mine']);
    expect(store.getState().chains.solana.patterns).toBe(before);
    expect(calls).toHaveLength(1);
  });
});
