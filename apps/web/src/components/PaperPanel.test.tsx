import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PAPER_STATE, SIGNALS, T0 } from '../__fixtures__/wire.js';
import { createStore, initialState } from '../state/store.js';
import { fixtureStore, renderWithStore, stubFetch } from '../test/helpers.js';
import { PaperPanel, PaperStats, TRADE_STATUS_TONE } from './PaperPanel.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('PaperPanel', () => {
  it('renders stat tiles, the equity chart, balances and the trade log with status chips', () => {
    renderWithStore(<PaperPanel />);
    expect(screen.getByTestId('paper-panel')).toBeInTheDocument();
    expect(screen.getByTestId('stat-equity')).toHaveTextContent('$20,006.20');
    expect(screen.getByTestId('stat-pnl')).toHaveTextContent('+$6.20');
    expect(screen.getByTestId('stat-trades')).toHaveTextContent('3');
    expect(screen.getByTestId('stat-win-rate')).toHaveTextContent('33.3%');
    expect(screen.getByTestId('stat-drawdown')).toHaveTextContent('$0.10');
    expect(screen.getByTestId('paper-equity')).toBeInTheDocument();

    const balances = screen.getByTestId('balances-table');
    const raydium = within(balances).getByTestId('balance-row-raydium');
    expect(raydium).toHaveTextContent('27.0000'); // 27 SOL
    expect(raydium).toHaveTextContent('5,000.00'); // USDC
    expect(raydium).toHaveTextContent('$10,003.10'); // 27 × 185.3 + 5000

    const trades = screen.getByTestId('trades-table');
    const rows = within(trades).getAllByTestId('trade-row');
    expect(rows.map((r) => r.getAttribute('data-status'))).toEqual([
      'failed',
      'reverted',
      'filled',
    ]);
    expect(
      within(trades)
        .getAllByTestId('trade-status')
        .map((c) => c.textContent),
    ).toEqual(['failed', 'reverted', 'filled']);
    expect(rows[2]).toHaveTextContent('+$0.61');
    expect(rows[2]).toHaveTextContent('612 ms');
    expect(TRADE_STATUS_TONE.filled).toBe('good');
  });

  it('shows a PnL that rounds to zero as an unsigned, neutral $0.00', () => {
    renderWithStore(
      <PaperStats state={{ ...PAPER_STATE, pnlUsd: -0.004, realizedPnlUsd: 0.004 }} />,
    );
    const tile = screen.getByTestId('stat-pnl');
    expect(tile).toHaveTextContent('PnL$0.00realised $0.00');
    expect(tile.querySelector('.text-delta-down')).toBeNull();
    expect(tile.querySelector('.text-delta-up')).toBeNull();
  });

  it('shows an empty state before the ledger arrives', () => {
    renderWithStore(<PaperPanel />, createStore(initialState()));
    expect(screen.getByTestId('paper-empty')).toBeInTheDocument();
  });

  it('switches the curve between equity and realised PnL', () => {
    renderWithStore(<PaperPanel />);
    expect(screen.getByTestId('paper-equity')).toHaveTextContent('Equity (mark-to-market)');
    fireEvent.click(screen.getByRole('button', { name: 'Realised PnL' }));
    expect(screen.getByTestId('paper-equity')).toHaveTextContent('Realised PnL (cumulative)');
  });

  it('saves settings through PUT /api/paper/settings and refreshes the state', async () => {
    const { calls } = stubFetch({
      '/api/paper/settings': {},
      '/api/paper/state': {
        ...PAPER_STATE,
        settings: { notionalUsd: 2500, minNetBps: 3, autoTrade: false },
      },
    });
    const store = fixtureStore();
    renderWithStore(<PaperPanel />, store);
    // The notional is the quoted size (NOTIONAL_USD): shown, never edited or sent.
    const notional = screen.getByTestId<HTMLInputElement>('settings-notional');
    expect(notional.disabled).toBe(true);
    expect(notional.value).toBe(String(PAPER_STATE.settings.notionalUsd));
    fireEvent.change(screen.getByTestId('settings-min-net-bps'), { target: { value: '3' } });
    fireEvent.click(screen.getByTestId('settings-auto-trade'));
    fireEvent.click(screen.getByTestId('settings-save'));
    expect(calls[0]).toEqual({
      url: '/api/paper/settings?chain=solana',
      method: 'PUT',
      body: { minNetBps: 3, autoTrade: false },
    });
    await waitFor(() => {
      expect(store.getState().chains.solana.paperState?.settings.notionalUsd).toBe(2500);
    });
    expect(screen.getByTestId<HTMLInputElement>('settings-auto-trade').checked).toBe(false);
  });

  it('rejects out-of-range settings locally', () => {
    const { calls } = stubFetch({});
    renderWithStore(<PaperPanel />);
    fireEvent.change(screen.getByTestId('settings-min-net-bps'), { target: { value: '5000' } });
    fireEvent.click(screen.getByTestId('settings-save'));
    expect(screen.getByRole('alert')).toHaveTextContent('Min net bps must be between');
    expect(calls).toHaveLength(0);
  });

  it('rejects an empty min net field instead of saving 0, and the values the API refuses', () => {
    const { calls } = stubFetch({});
    renderWithStore(<PaperPanel />);
    const input = screen.getByTestId<HTMLInputElement>('settings-min-net-bps');
    // A cleared field (and any text a number input cannot parse, which it reports as '').
    fireEvent.change(input, { target: { value: '' } });
    fireEvent.click(screen.getByTestId('settings-save'));
    expect(calls).toHaveLength(0);
    expect(screen.getByRole('alert')).toHaveTextContent('Enter a min net bps value');
    // The API accepts 0 … 1000 (apps/api/src/routes/paper.ts): the form must not promise more.
    for (const value of ['-5', '-0.1', '1000.5']) {
      fireEvent.change(input, { target: { value } });
      fireEvent.click(screen.getByTestId('settings-save'));
      expect(screen.getByRole('alert')).toHaveTextContent(
        'Min net bps must be between 0 and 1000.',
      );
    }
    expect(calls).toHaveLength(0);
    expect(input.min).toBe('0');
    expect(input.max).toBe('1000');
  });

  it('accepts the bounds 0 and 1000', async () => {
    const { calls } = stubFetch({ '/api/paper/settings': {}, '/api/paper/state': PAPER_STATE });
    const store = fixtureStore();
    renderWithStore(<PaperPanel />, store);
    for (const value of ['0', '1000']) {
      fireEvent.change(screen.getByTestId('settings-min-net-bps'), { target: { value } });
      fireEvent.click(screen.getByTestId('settings-save'));
      expect(screen.queryByRole('alert')).toBeNull();
      await waitFor(() => {
        expect(screen.getByTestId('settings-save')).toBeEnabled();
      });
    }
    expect(calls.filter((c) => c.method === 'PUT').map((c) => c.body)).toEqual([
      { minNetBps: 0, autoTrade: true },
      { minNetBps: 1000, autoTrade: true },
    ]);
  });

  it('keeps keyboard focus inside the reset control at every step', async () => {
    let finishReset: (value: unknown) => void = () => undefined;
    stubFetch({
      '/api/paper/reset': () =>
        new Promise((resolve) => {
          finishReset = resolve;
        }),
      '/api/prices': [],
      '/api/opportunities': [],
      '/api/paper/state': PAPER_STATE,
      '/api/paper/trades': [],
      '/api/signals': SIGNALS,
      '/api/patterns': [],
    });
    const store = fixtureStore();
    renderWithStore(<PaperPanel />, store);
    const resetButton = (): HTMLElement => screen.getByTestId('reset-button');

    // Step 1: opening the prompt moves focus to Cancel, the safe default, and names the group.
    resetButton().focus();
    fireEvent.click(resetButton());
    expect(screen.getByRole('group', { name: 'Confirm ledger reset' })).toBe(
      screen.getByTestId('reset-confirm'),
    );
    expect(document.activeElement).toBe(screen.getByTestId('reset-confirm-no'));

    // Step 2a: Cancel hands focus back to the button that opened the prompt.
    fireEvent.click(screen.getByTestId('reset-confirm-no'));
    expect(document.activeElement).toBe(resetButton());

    // Step 2b: confirming does too, even while the reset request is still running.
    fireEvent.click(resetButton());
    fireEvent.click(screen.getByTestId('reset-confirm-yes'));
    expect(store.getState().pending.reset).toBe(true);
    expect(document.activeElement).toBe(resetButton());
    expect(resetButton()).toHaveAttribute('aria-disabled', 'true');
    // Busy, not removed from the tab order; a second activation does nothing.
    fireEvent.click(resetButton());
    expect(screen.queryByTestId('reset-confirm')).toBeNull();

    finishReset({});
    await waitFor(() => {
      expect(store.getState().pending.reset).toBe(false);
    });
    expect(document.activeElement).toBe(resetButton());
    expect(resetButton()).not.toHaveAttribute('aria-disabled', 'true');
  });

  it('resets only after confirmation', async () => {
    const { calls } = stubFetch({
      '/api/paper/reset': {},
      '/api/prices': [],
      '/api/opportunities': [],
      '/api/paper/state': PAPER_STATE,
      '/api/paper/trades': [],
      '/api/signals': SIGNALS,
      '/api/patterns': [],
    });
    const store = fixtureStore();
    renderWithStore(<PaperPanel />, store);
    fireEvent.click(screen.getByTestId('reset-button'));
    expect(screen.getByTestId('reset-confirm')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('reset-confirm-no'));
    expect(screen.queryByTestId('reset-confirm')).toBeNull();
    expect(calls).toHaveLength(0);
    fireEvent.click(screen.getByTestId('reset-button'));
    fireEvent.click(screen.getByTestId('reset-confirm-yes'));
    expect(calls[0]).toEqual({ url: '/api/paper/reset?chain=solana', method: 'POST', body: {} });
    await waitFor(() => {
      expect(store.getState().pending.reset).toBe(false);
    });
    expect(calls.some((c) => c.url.startsWith('/api/paper/state'))).toBe(true);
    expect(T0).toBeGreaterThan(0);
  });
});
