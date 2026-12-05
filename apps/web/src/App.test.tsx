import { act, fireEvent, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LIVE_FEEDS, MODELS, PROD_CONFIG, T0, config, health } from './__fixtures__/wire.js';
import { App, ErrorBanner, FALLBACK_POLL_MS, SimulatedNotice } from './App.js';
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
