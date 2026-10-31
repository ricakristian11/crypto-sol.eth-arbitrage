import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Chain } from '@arb/core';
import {
  FEEDS,
  LIVE_FEEDS,
  MODELS,
  PAPER_STATE,
  PROD_CONFIG,
  SIGNALS,
  T0,
  config,
  health,
} from '../__fixtures__/wire.js';
import { createStore, initialState } from '../state/store.js';
import type { RecordedCall } from '../test/helpers.js';
import { fixtureStore, renderWithStore, stubFetch } from '../test/helpers.js';
import { ExchangeArea } from './ExchangeArea.js';
import {
  ChainSwitch,
  DATA_SOURCE_LABEL,
  DataSourceBadge,
  EnvBadge,
  Header,
  ModelPicker,
} from './Header.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

function chainRoutes() {
  return stubFetch({
    '/api/chain': ({ body }: RecordedCall) => body,
    '/api/prices': [],
    '/api/opportunities': [],
    '/api/paper/state': PAPER_STATE,
    '/api/paper/trades': [],
    '/api/signals': SIGNALS,
    '/api/patterns': [],
  });
}

describe('ChainSwitch', () => {
  it('calls PUT /api/chain, tells the socket and switches the view', async () => {
    const { calls } = chainRoutes();
    const store = fixtureStore();
    const sink = { setChain: vi.fn<(c: Chain) => void>() };
    renderWithStore(
      <>
        <ChainSwitch socket={sink} />
        <ExchangeArea />
      </>,
      store,
    );
    expect(screen.getByTestId('chain-switch-solana')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('venue-row-raydium')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('chain-switch-ethereum'));

    expect(store.getState().chain).toBe('ethereum');
    expect(sink.setChain).toHaveBeenCalledWith('ethereum');
    expect(screen.getByTestId('chain-switch-ethereum')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('chain-switch-solana')).toHaveAttribute('aria-pressed', 'false');
    expect(screen.queryByTestId('venue-row-raydium')).toBeNull();
    expect(screen.getByTestId('venue-row-uniswap-v3-500')).toBeInTheDocument();

    const put = calls.find((c) => c.url === '/api/chain');
    expect(put).toEqual({ url: '/api/chain', method: 'PUT', body: { chain: 'ethereum' } });
    await waitFor(() => {
      expect(store.getState().pending.chain).toBe(false);
    });
    expect(calls.some((c) => c.url.startsWith('/api/prices?chain=ethereum'))).toBe(true);
    expect(store.getState().errors).toEqual([]);
  });

  it('surfaces a rejected switch as an error but keeps the selected view', async () => {
    stubFetch({
      '/api/chain': () =>
        new Response(JSON.stringify({ error: { code: 'bad', message: 'nope' } }), { status: 400 }),
      '/api/prices': [],
      '/api/opportunities': [],
      '/api/paper/state': PAPER_STATE,
      '/api/paper/trades': [],
      '/api/signals': SIGNALS,
      '/api/patterns': [],
    });
    const store = fixtureStore();
    renderWithStore(<ChainSwitch />, store);
    fireEvent.click(screen.getByTestId('chain-switch-ethereum'));
    await waitFor(() => {
      expect(store.getState().errors.length).toBeGreaterThan(0);
    });
    expect(store.getState().errors[0]?.source).toBe('PUT /api/chain');
    expect(store.getState().chain).toBe('ethereum');
  });

  it('does nothing when the active chain is clicked', () => {
    const { calls } = chainRoutes();
    renderWithStore(<ChainSwitch />);
    fireEvent.click(screen.getByTestId('chain-switch-solana'));
    expect(calls).toHaveLength(0);
  });
});

describe('ModelPicker', () => {
  it('is hidden when the LLM is disabled or config is unknown', () => {
    renderWithStore(<ModelPicker />, createStore(initialState()));
    expect(screen.queryByTestId('model-picker')).toBeNull();
    const prod = createStore(initialState());
    prod.dispatch({ type: 'config', config: PROD_CONFIG });
    renderWithStore(<ModelPicker />, prod);
    expect(screen.queryByTestId('model-picker')).toBeNull();
  });

  it('lists the allowed models and PUTs the selection', async () => {
    const { calls } = stubFetch({
      '/api/models/selected': {},
      '/api/config': config({ llm: { ...config().llm, selectedModel: 'claude-haiku-5-5' } }),
      '/api/models': { ...MODELS, selected: 'claude-haiku-5-5' },
    });
    const store = fixtureStore();
    store.dispatch({ type: 'models', models: MODELS });
    renderWithStore(<ModelPicker />, store);
    const picker = screen.getByTestId<HTMLSelectElement>('model-picker');
    expect(picker.value).toBe('claude-opus-5-5');
    expect(Array.from(picker.options).map((o) => o.textContent)).toEqual([
      'Claude Opus 5.5',
      'Claude Sonnet 5.5',
      'Claude Haiku 5.5',
    ]);
    fireEvent.change(picker, { target: { value: 'claude-haiku-5-5' } });
    expect(calls[0]).toEqual({
      url: '/api/models/selected',
      method: 'PUT',
      body: { model: 'claude-haiku-5-5' },
    });
    await waitFor(() => {
      expect(store.getState().config?.llm.selectedModel).toBe('claude-haiku-5-5');
    });
    expect(picker.value).toBe('claude-haiku-5-5');
  });
});

describe('DataSourceBadge', () => {
  it('maps feed statuses to LIVE / SIMULATED / MIXED / DOWN', () => {
    const cases: [typeof FEEDS, string][] = [
      [LIVE_FEEDS, 'LIVE'],
      [FEEDS, 'SIMULATED'],
      [[...LIVE_FEEDS, ...FEEDS], 'MIXED'],
      [LIVE_FEEDS.map((f) => ({ ...f, health: 'down' as const })), 'DOWN'],
    ];
    for (const [feeds, label] of cases) {
      const store = createStore(initialState());
      store.dispatch({
        type: 'envelope',
        envelope: { type: 'feed_status', chain: 'solana', ts: T0, payload: feeds },
      });
      const { unmount } = renderWithStore(<DataSourceBadge />, store);
      expect(screen.getByTestId('data-source-badge')).toHaveTextContent(label);
      unmount();
    }
    expect(Object.values(DATA_SOURCE_LABEL).sort()).toEqual(['DOWN', 'LIVE', 'MIXED', 'SIMULATED']);
  });

  it('shows DOWN before any feed status and follows the selected chain', () => {
    const store = createStore(initialState());
    renderWithStore(<DataSourceBadge />, store);
    expect(screen.getByTestId('data-source-badge')).toHaveTextContent('DOWN');
    act(() => {
      store.dispatch({
        type: 'health',
        health: health({
          chains: {
            solana: { source: 'live', feeds: [] },
            ethereum: { source: 'mixed', feeds: [] },
          },
        }),
      });
    });
    expect(screen.getByTestId('data-source-badge')).toHaveTextContent('LIVE');
    act(() => {
      store.dispatch({ type: 'select_chain', chain: 'ethereum' });
    });
    expect(screen.getByTestId('data-source-badge')).toHaveTextContent('MIXED');
  });
});

describe('Header', () => {
  it('shows the env badge, the data source and the model picker in dev', () => {
    chainRoutes();
    const store = fixtureStore();
    renderWithStore(<Header />, store);
    expect(screen.getByTestId('env-badge')).toHaveTextContent('DEV');
    expect(screen.getByTestId('data-source-badge')).toHaveTextContent('SIMULATED');
    expect(screen.getByTestId('model-picker')).toBeInTheDocument();
    expect(screen.getByTestId('chain-switch')).toBeInTheDocument();
  });

  it('hides the model picker and shows PROD in prod', () => {
    const store = createStore(initialState());
    store.dispatch({ type: 'config', config: PROD_CONFIG });
    renderWithStore(
      <>
        <EnvBadge />
        <ModelPicker />
      </>,
      store,
    );
    expect(screen.getByTestId('env-badge')).toHaveTextContent('PROD');
    expect(screen.queryByTestId('model-picker')).toBeNull();
  });
});
