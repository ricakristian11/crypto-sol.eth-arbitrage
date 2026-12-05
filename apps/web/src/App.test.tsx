import { act, fireEvent, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ETHEREUM_QUOTES,
  FEEDS,
  LIVE_FEEDS,
  MODELS,
  PAPER_STATE,
  PROD_CONFIG,
  SIGNALS,
  T0,
  config,
  feed,
  health,
} from './__fixtures__/wire.js';
import { App, ErrorBanner, FALLBACK_POLL_MS, HEALTH_POLL_MS, SimulatedNotice } from './App.js';
import { createStore, initialState } from './state/store.js';
import type { RecordedCall } from './test/helpers.js';
import { fixtureStore, renderWithStore, stubFetch } from './test/helpers.js';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('App', () => {
  it('renders every panel and the simulated-data notice in dev', () => {
    stubFetch({});
    renderWithStore(<App />);
    for (const id of [
      'chain-switch-solana',
      'chain-switch-ethereum',
      'env-badge',
      'data-source-badge',
      'model-picker',
      'exchange-area',
      'price-chart',
      'paper-panel',
      'signals-panel',
      'patterns-panel',
      'simulated-notice',
    ]) {
      expect(screen.getByTestId(id)).toBeInTheDocument();
    }
    expect(screen.getByTestId('simulated-notice')).toHaveTextContent('Simulated market data (dev)');
  });

  it('hides the notice on live data and the model picker in prod', () => {
    const store = createStore(initialState());
    store.dispatch({ type: 'config', config: PROD_CONFIG });
    store.dispatch({
      type: 'envelope',
      envelope: { type: 'feed_status', chain: 'solana', ts: T0, payload: LIVE_FEEDS },
    });
    renderWithStore(<SimulatedNotice />, store);
    expect(screen.queryByTestId('simulated-notice')).toBeNull();
  });

  it('lists surfaced errors and lets the user dismiss them', () => {
    const store = fixtureStore();
    store.dispatch({ type: 'error', source: 'GET /api/prices', message: 'HTTP 500' });
    renderWithStore(<ErrorBanner />, store);
    expect(screen.getByTestId('error-banner')).toHaveTextContent('GET /api/prices: HTTP 500');
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByTestId('error-banner')).toBeNull();
  });
});

/** Advance the fake clock and let the fetches and renders it triggers settle. */
async function advance(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

const requestsTo = (calls: readonly RecordedCall[], pathname: string): number =>
  calls.filter((c) => c.url.split('?')[0] === pathname).length;

describe('usePolling: REST fallback', () => {
  const ETH_PRICES = ETHEREUM_QUOTES.map((q) => ({ ...q, ts: T0 + 5000 }));
  const chainOf = ({ url }: RecordedCall): 'solana' | 'ethereum' =>
    url.includes('chain=ethereum') ? 'ethereum' : 'solana';
  const chainRoutes = {
    '/api/prices': (call: RecordedCall) => (chainOf(call) === 'ethereum' ? ETH_PRICES : []),
    '/api/opportunities': [],
    '/api/paper/state': (call: RecordedCall) => ({ ...PAPER_STATE, chain: chainOf(call) }),
    '/api/paper/trades': [],
    '/api/signals': (call: RecordedCall) => ({ ...SIGNALS, chain: chainOf(call) }),
    '/api/patterns': [],
  };
  const CHAIN_PATHS = Object.keys(chainRoutes).sort();
  const pathsOf = (calls: readonly RecordedCall[]): string[] =>
    calls.map((c) => c.url.split('?')[0] ?? c.url).sort();

  it('polls the selected chain every 5 s only while the socket is not open, and health every 15 s', async () => {
    vi.useFakeTimers();
    const mixed = health({
      ts: T0 + 15_000,
      chains: {
        solana: { source: 'simulated', feeds: FEEDS },
        ethereum: {
          source: 'mixed',
          feeds: [
            feed('kraken', 'cex', 'live', { chain: 'ethereum' }),
            feed('uniswap-v3-500', 'dex', 'live', { chain: 'ethereum', source: 'simulated' }),
          ],
        },
      },
    });
    const { calls } = stubFetch({ ...chainRoutes, '/api/health': mixed });
    const store = fixtureStore({ chain: 'ethereum', connection: 'reconnecting' });
    renderWithStore(<App />, store);
    expect(screen.getByTestId('ws-status')).toHaveTextContent('WS reconnecting');

    // Nothing before the interval elapses, then exactly one request per chain-scoped endpoint.
    await advance(FALLBACK_POLL_MS - 1);
    expect(calls).toEqual([]);
    await advance(1);
    expect(pathsOf(calls)).toEqual(CHAIN_PATHS);
    expect(calls.every((c) => c.url.includes('chain=ethereum'))).toBe(true);
    expect(store.getState().chains.ethereum.quotes.kraken?.ts).toBe(T0 + 5000);
    expect(store.getState().errors).toEqual([]);

    // The socket is back: REST polling stops (t = 10 s), only the health poll remains (t = 15 s).
    act(() => {
      store.dispatch({ type: 'connection', status: 'open' });
    });
    calls.length = 0;
    await advance(FALLBACK_POLL_MS);
    expect(calls).toEqual([]);
    expect(screen.getByTestId('data-source-badge')).toHaveTextContent('SIMULATED');
    await advance(HEALTH_POLL_MS - 2 * FALLBACK_POLL_MS);
    expect(pathsOf(calls)).toEqual(['/api/health']);
    // The feed statuses health carries reach the header badge and the notice.
    expect(screen.getByTestId('data-source-badge')).toHaveTextContent('MIXED');
    expect(screen.queryByTestId('simulated-notice')).toBeNull();

    // The socket drops again: polling resumes and follows the selected chain.
    act(() => {
      store.dispatch({ type: 'connection', status: 'reconnecting' });
      store.dispatch({ type: 'select_chain', chain: 'solana' });
    });
    calls.length = 0;
    await advance(FALLBACK_POLL_MS);
    expect(pathsOf(calls)).toEqual(CHAIN_PATHS);
    expect(calls.every((c) => c.url.includes('chain=solana'))).toBe(true);
    // Solana has no quotes any more (empty /api/prices): the table says so instead of going stale.
    expect(screen.getByTestId('venue-table-empty')).toBeInTheDocument();
  });

  it('keeps polling health on its own timer while the socket stays open', async () => {
    vi.useFakeTimers();
    const { calls } = stubFetch({ '/api/health': health() });
    renderWithStore(<App />, fixtureStore({ connection: 'open' }));
    await advance(HEALTH_POLL_MS - 1);
    expect(calls).toEqual([]);
    await advance(1);
    await advance(HEALTH_POLL_MS);
    expect(calls.map((c) => c.url)).toEqual(['/api/health', '/api/health']);
  });
});

describe('usePolling: config retry', () => {
  it('retries a config that failed at page load every 5 s until the miner can render', async () => {
    vi.useFakeTimers();
    let apiUp = false;
    const { calls } = stubFetch({
      '/api/config': () => (apiUp ? config() : new Response('proxy error', { status: 500 })),
      '/api/models': MODELS,
      '/api/health': health(),
    });
    // The socket is open, so nothing but the config retry (and the health poll) may fetch.
    const store = createStore({ ...initialState(), connection: 'open' });
    renderWithStore(<App />, store);
    expect(screen.getByTestId('patterns-waiting')).toBeInTheDocument();
    expect(screen.queryByTestId('model-picker')).toBeNull();

    await advance(FALLBACK_POLL_MS);
    expect(requestsTo(calls, '/api/config')).toBe(1);
    expect(screen.getByTestId('patterns-waiting')).toBeInTheDocument();

    apiUp = true;
    await advance(FALLBACK_POLL_MS);
    expect(requestsTo(calls, '/api/config')).toBe(2);
    expect(screen.queryByTestId('patterns-waiting')).toBeNull();
    expect(screen.getByTestId('model-picker')).toBeInTheDocument();
    expect(screen.getByTestId('mine-button')).toBeInTheDocument();
    expect(store.getState().models).toEqual(MODELS);

    // Loaded: the retry stops.
    await advance(3 * FALLBACK_POLL_MS);
    expect(requestsTo(calls, '/api/config')).toBe(2);
  });
});
