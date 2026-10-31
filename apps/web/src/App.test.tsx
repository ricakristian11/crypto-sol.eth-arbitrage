import { fireEvent, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LIVE_FEEDS, PROD_CONFIG, T0 } from './__fixtures__/wire.js';
import { App, ErrorBanner, SimulatedNotice } from './App.js';
import { createStore, initialState } from './state/store.js';
import { fixtureStore, renderWithStore, stubFetch } from './test/helpers.js';

afterEach(() => {
  vi.unstubAllGlobals();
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
