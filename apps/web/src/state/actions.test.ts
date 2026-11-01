import { afterEach, describe, expect, it, vi } from 'vitest';
import { PAPER_STATE, SIGNALS, SOLANA_QUOTES, T0, TRADE, quote } from '../__fixtures__/wire.js';
import { fixtureStore, stubFetch } from '../test/helpers.js';
import { refreshChain, resetPaper } from './actions.js';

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
