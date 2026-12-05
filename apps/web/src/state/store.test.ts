import { describe, expect, it } from 'vitest';
import type { PaperStateWire, PaperTradeWire, WsEnvelope } from '@arb/core/wire';
import {
  ETHEREUM_QUOTES,
  FAILED_TRADE,
  FEEDS,
  LIVE_FEEDS,
  OPPORTUNITY,
  PAPER_STATE,
  PATTERN,
  REVERTED_TRADE,
  SIGNALS,
  SOLANA_QUOTES,
  T0,
  TRADE,
  config,
  health,
  quote,
} from '../__fixtures__/wire.js';
import {
  PRICE_HISTORY_MAX_ROWS,
  PRICE_HISTORY_MINUTES,
  TRADES_MAX,
  applyEnvelope,
  createStore,
  dataSourceFor,
  deriveDataSource,
  emptyChainSlice,
  initialState,
  rankedOpportunities,
  reduce,
  sortedQuotes,
} from './store.js';

const env = <T extends WsEnvelope['type']>(
  type: T,
  payload: Extract<WsEnvelope, { type: T }>['payload'],
  chain: 'solana' | 'ethereum' = 'solana',
  ts = T0,
): WsEnvelope => ({ type, chain, ts, payload }) as WsEnvelope;

describe('applyEnvelope', () => {
  it('fills every field from a snapshot', () => {
    const slice = applyEnvelope(
      emptyChainSlice(),
      env('snapshot', {
        quotes: SOLANA_QUOTES,
        opportunities: [OPPORTUNITY],
        paperState: PAPER_STATE,
        feeds: FEEDS,
        patterns: [PATTERN],
        signals: SIGNALS,
      }),
    );
    expect(Object.keys(slice.quotes).sort()).toEqual(['binance', 'orca', 'raydium']);
    expect(slice.opportunities).toEqual([OPPORTUNITY]);
    expect(slice.paperState).toBe(PAPER_STATE);
    expect(slice.trades.map((t) => t.id)).toEqual([FAILED_TRADE.id, REVERTED_TRADE.id, TRADE.id]);
    expect(slice.patterns).toEqual([PATTERN]);
    expect(slice.signals).toBe(SIGNALS);
    expect(slice.feeds).toEqual(FEEDS);
    expect(slice.priceHistory).toEqual([
      { ts: T0, mids: { raydium: 185.2, orca: 185.5, binance: 185.3 } },
    ]);
    expect(slice.lastTs).toBe(T0);
  });

  it('keeps the newer quote of a venue that is in the payload and appends price rows', () => {
    let slice = applyEnvelope(emptyChainSlice(), env('quotes', SOLANA_QUOTES));
    const older = quote('raydium', 100, { ts: T0 - 5000 });
    const newer = quote('orca', 186, { ts: T0 + 1000 });
    slice = applyEnvelope(slice, env('quotes', [older, newer], 'solana', T0 + 1000));
    expect(slice.quotes.raydium?.mid).toBe(185.2);
    expect(slice.quotes.orca?.mid).toBe(186);
    expect(slice.priceHistory).toHaveLength(2);
    expect(slice.priceHistory[1]).toEqual({ ts: T0 + 1000, mids: { raydium: 100, orca: 186 } });
  });

  it('treats a quotes payload as the complete venue set: a withdrawn venue is removed', () => {
    // FeedManager withdraws the quote of a down venue, so the next tick simply omits it.
    let slice = applyEnvelope(emptyChainSlice(), env('quotes', SOLANA_QUOTES));
    expect(Object.keys(slice.quotes).sort()).toEqual(['binance', 'orca', 'raydium']);
    const tick = [
      quote('raydium', 185.3, { ts: T0 + 1000 }),
      quote('orca', 185.6, { ts: T0 + 1000 }),
    ];
    slice = applyEnvelope(slice, env('quotes', tick, 'solana', T0 + 1000));
    expect(Object.keys(slice.quotes).sort()).toEqual(['orca', 'raydium']);
    expect(slice.quotes.binance).toBeUndefined();
    // Every venue down: the payload is empty and so is the table.
    slice = applyEnvelope(slice, env('quotes', [], 'solana', T0 + 2000));
    expect(slice.quotes).toEqual({});
    // The price history keeps what was observed.
    expect(slice.priceHistory).toHaveLength(2);
  });

  it('merges a same-tick quotes envelope into the last price row and drops stale ticks', () => {
    let slice = applyEnvelope(emptyChainSlice(), env('quotes', [quote('raydium', 1)]));
    slice = applyEnvelope(slice, env('quotes', [quote('orca', 2)]));
    expect(slice.priceHistory).toEqual([{ ts: T0, mids: { raydium: 1, orca: 2 } }]);
    const before = slice.priceHistory;
    slice = applyEnvelope(slice, env('quotes', [quote('orca', 3)], 'solana', T0 - 1));
    expect(slice.priceHistory).toBe(before);
  });

  it('trims the price ring buffer by time window and row cap', () => {
    let slice = emptyChainSlice();
    const step = 1000;
    const rows = PRICE_HISTORY_MAX_ROWS + 50;
    for (let i = 0; i < rows; i += 1) {
      slice = applyEnvelope(
        slice,
        env('quotes', [quote('raydium', i + 1)], 'solana', T0 + i * step),
      );
    }
    expect(slice.priceHistory.length).toBeLessThanOrEqual(PRICE_HISTORY_MAX_ROWS);
    const last = slice.priceHistory[slice.priceHistory.length - 1];
    const first = slice.priceHistory[0];
    expect(last?.ts).toBe(T0 + (rows - 1) * step);
    expect((last?.ts ?? 0) - (first?.ts ?? 0)).toBeLessThanOrEqual(PRICE_HISTORY_MINUTES * 60_000);
  });

  it('replaces opportunities, feeds, patterns and signals wholesale', () => {
    let slice = applyEnvelope(emptyChainSlice(), env('opportunities', [OPPORTUNITY]));
    slice = applyEnvelope(slice, env('opportunities', []));
    expect(slice.opportunities).toEqual([]);
    slice = applyEnvelope(slice, env('feed_status', LIVE_FEEDS));
    expect(slice.feeds).toBe(LIVE_FEEDS);
    slice = applyEnvelope(slice, env('patterns', [PATTERN]));
    expect(slice.patterns).toEqual([PATTERN]);
    slice = applyEnvelope(slice, env('signals', SIGNALS));
    expect(slice.signals).toBe(SIGNALS);
  });

  it('upserts trades newest-first, de-duplicated by id, capped', () => {
    let slice = applyEnvelope(emptyChainSlice(), env('trade', TRADE));
    slice = applyEnvelope(slice, env('trade', { ...TRADE, status: 'reverted' }));
    expect(slice.trades).toHaveLength(1);
    expect(slice.trades[0]?.status).toBe('reverted');
    slice = applyEnvelope(slice, env('paper_state', PAPER_STATE));
    expect(slice.trades.map((t) => t.id)).toEqual([FAILED_TRADE.id, REVERTED_TRADE.id, TRADE.id]);
    expect(slice.paperState).toBe(PAPER_STATE);
    for (let i = 0; i < TRADES_MAX + 10; i += 1) {
      slice = applyEnvelope(
        slice,
        env('trade', { ...TRADE, id: `solana-${String(i + 100)}`, ts: T0 + i }),
      );
    }
    expect(slice.trades).toHaveLength(TRADES_MAX);
  });

  it('ignores chain_changed at slice level', () => {
    const slice = emptyChainSlice();
    expect(applyEnvelope(slice, env('chain_changed', { chain: 'ethereum' }))).toBe(slice);
  });
});

describe('applyEnvelope: a new ledger epoch replaces the trade log', () => {
  const paper = (trades: number, lastTrades: PaperTradeWire[]): PaperStateWire => ({
    ...PAPER_STATE,
    metrics: { ...PAPER_STATE.metrics, trades, wins: 0, losses: trades },
    lastTrades,
  });
  const snapshot = (paperState: PaperStateWire, ts: number): WsEnvelope =>
    env(
      'snapshot',
      {
        quotes: SOLANA_QUOTES,
        opportunities: [],
        paperState,
        feeds: FEEDS,
        patterns: [],
        signals: SIGNALS,
      },
      'solana',
      ts,
    );

  it('another client resets the ledger: the paper_state with zero trades empties the table', () => {
    let slice = applyEnvelope(emptyChainSlice(), env('paper_state', PAPER_STATE));
    expect(slice.trades).toHaveLength(3);
    const epoch = slice.tradesEpoch;
    slice = applyEnvelope(slice, env('paper_state', paper(0, []), 'solana', T0 + 5000));
    expect(slice.trades).toEqual([]);
    expect(slice.paperState?.metrics.trades).toBe(0);
    expect(slice.tradesEpoch).toBe(epoch + 1);
    // The snapshot of the reset ledger (reconnect) keeps it empty.
    slice = applyEnvelope(slice, snapshot(paper(0, []), T0 + 6000));
    expect(slice.trades).toEqual([]);
  });

  it('an API restart: the snapshot of a ledger with fewer trades replaces the old rows', () => {
    let slice = applyEnvelope(emptyChainSlice(), env('paper_state', PAPER_STATE));
    const reborn = { ...TRADE, id: 'solana-000001', ts: T0 + 60_000, settledTs: T0 + 60_500 };
    slice = applyEnvelope(slice, snapshot(paper(1, [reborn]), T0 + 61_000));
    expect(slice.trades).toEqual([reborn]);
  });

  it('an API restart seen late: a reused trade id with another timestamp marks the new epoch', () => {
    // The new process has already settled more trades than the old one, so the count alone does
    // not show the restart; `lastTrades` is capped, so the old rows would otherwise survive.
    let slice = applyEnvelope(emptyChainSlice(), env('paper_state', PAPER_STATE));
    const third = { ...TRADE, id: 'solana-000003', ts: T0 + 90_000, settledTs: T0 + 90_500 };
    const fourth = { ...TRADE, id: 'solana-000004', ts: T0 + 91_000, settledTs: T0 + 91_500 };
    slice = applyEnvelope(slice, snapshot(paper(4, [third, fourth]), T0 + 92_000));
    expect(slice.trades).toEqual([fourth, third]);
  });

  it('a reset missed while disconnected: more local rows than the ledger holds means a new epoch', () => {
    let slice = applyEnvelope(emptyChainSlice(), env('paper_state', PAPER_STATE));
    // Ids are not reused within one process, so nothing collides and the count went up.
    const next = [4, 5, 6, 7].map((n) => ({
      ...TRADE,
      id: `solana-00000${String(n)}`,
      ts: T0 + 100_000 + n,
      settledTs: T0 + 100_500 + n,
    }));
    slice = applyEnvelope(slice, snapshot(paper(4, next), T0 + 101_000));
    expect(slice.trades.map((t) => t.id)).toEqual([
      'solana-000007',
      'solana-000006',
      'solana-000005',
      'solana-000004',
    ]);
  });

  it('keeps merging while the ledger only grows', () => {
    let slice = applyEnvelope(emptyChainSlice(), env('paper_state', PAPER_STATE));
    const epoch = slice.tradesEpoch;
    const fourth = { ...TRADE, id: 'solana-000004', ts: T0 + 9000, settledTs: T0 + 9500 };
    slice = applyEnvelope(slice, env('trade', fourth, 'solana', T0 + 9500));
    // `lastTrades` is a capped tail: older rows the client already holds must stay.
    slice = applyEnvelope(slice, env('paper_state', paper(4, [fourth]), 'solana', T0 + 9600));
    expect(slice.trades.map((t) => t.id)).toEqual([
      fourth.id,
      FAILED_TRADE.id,
      REVERTED_TRADE.id,
      TRADE.id,
    ]);
    expect(slice.tradesEpoch).toBe(epoch);
  });
});

describe('reduce: chain filtering and app-level actions', () => {
  it('routes an envelope to the slice of its chain only', () => {
    let state = initialState('solana');
    state = reduce(state, {
      type: 'envelope',
      envelope: env('quotes', ETHEREUM_QUOTES, 'ethereum'),
    });
    expect(Object.keys(state.chains.solana.quotes)).toEqual([]);
    expect(Object.keys(state.chains.ethereum.quotes).sort()).toEqual(['kraken', 'uniswap-v3-500']);
    expect(state.chain).toBe('solana');
  });

  it('chain_changed switches the selected chain without touching slices', () => {
    const state = initialState('solana');
    const next = reduce(state, {
      type: 'envelope',
      envelope: env('chain_changed', { chain: 'ethereum' }),
    });
    expect(next.chain).toBe('ethereum');
    expect(next.chains).toBe(state.chains);
    expect(
      reduce(next, { type: 'envelope', envelope: env('chain_changed', { chain: 'ethereum' }) }),
    ).toBe(next);
  });

  it('select_chain is idempotent', () => {
    const state = initialState('solana');
    expect(reduce(state, { type: 'select_chain', chain: 'solana' })).toBe(state);
    expect(reduce(state, { type: 'select_chain', chain: 'ethereum' }).chain).toBe('ethereum');
  });

  it('health seeds the feed statuses of a chain that has none yet', () => {
    let state = initialState();
    const h = health({
      chains: {
        solana: { source: 'live', feeds: LIVE_FEEDS },
        ethereum: { source: 'simulated', feeds: FEEDS },
      },
    });
    state = reduce(state, { type: 'health', health: h });
    expect(state.health?.env).toBe('dev');
    expect(state.chains.solana.feeds).toEqual(LIVE_FEEDS);
    expect(state.chains.ethereum.feeds).toEqual(FEEDS);
  });

  it('a health response newer than the last feed status replaces it (REST fallback polling)', () => {
    // The socket is down: the 15 s health poll is the only source of feed statuses.
    let state = initialState();
    state = reduce(state, { type: 'envelope', envelope: env('feed_status', LIVE_FEEDS) });
    expect(dataSourceFor(state)).toBe('live');
    const down = LIVE_FEEDS.map((f) => ({ ...f, health: 'down' as const }));
    state = reduce(state, {
      type: 'health',
      health: health({
        ts: T0 + 15_000,
        chains: {
          solana: { source: 'down', feeds: down },
          ethereum: { source: 'simulated', feeds: [] },
        },
      }),
    });
    expect(state.chains.solana.feeds).toEqual(down);
    expect(dataSourceFor(state)).toBe('down');
    // Beta: the simulated fallback took over. The badge must say so without a reload.
    const substituted = LIVE_FEEDS.map((f) => ({ ...f, source: 'simulated' as const }));
    state = reduce(state, {
      type: 'health',
      health: health({
        ts: T0 + 30_000,
        chains: {
          solana: { source: 'simulated', feeds: substituted },
          ethereum: { source: 'simulated', feeds: [] },
        },
      }),
    });
    expect(dataSourceFor(state)).toBe('simulated');
    // No statuses at all: fall back to the chain source health reports.
    state = reduce(state, {
      type: 'health',
      health: health({
        ts: T0 + 45_000,
        chains: {
          solana: { source: 'mixed', feeds: [] },
          ethereum: { source: 'simulated', feeds: [] },
        },
      }),
    });
    expect(state.chains.solana.feeds).toEqual([]);
    expect(dataSourceFor(state)).toBe('mixed');
  });

  it('a health response older than the last feed_status envelope or snapshot is ignored for feeds', () => {
    let state = initialState();
    state = reduce(state, {
      type: 'envelope',
      envelope: env('feed_status', LIVE_FEEDS, 'solana', T0 + 20_000),
    });
    const stale = health({
      ts: T0 + 15_000,
      chains: {
        solana: { source: 'simulated', feeds: FEEDS },
        ethereum: { source: 'simulated', feeds: [] },
      },
    });
    state = reduce(state, { type: 'health', health: stale });
    expect(state.chains.solana.feeds).toBe(LIVE_FEEDS);
    expect(state.health).toBe(stale);
    expect(dataSourceFor(state)).toBe('live');
  });

  it('clear_trades empties one chain ledger (after a reset) and starts a new trades epoch', () => {
    let state = reduce(initialState(), { type: 'trades', chain: 'solana', trades: [TRADE] });
    state = reduce(state, {
      type: 'trades',
      chain: 'ethereum',
      trades: [{ ...TRADE, chain: 'ethereum' }],
    });
    const cleared = reduce(state, { type: 'clear_trades', chain: 'solana' });
    expect(cleared.chains.solana.trades).toEqual([]);
    expect(cleared.chains.solana.tradesEpoch).toBe(state.chains.solana.tradesEpoch + 1);
    expect(cleared.chains.ethereum.trades).toHaveLength(1);
    expect(cleared.chains.ethereum.tradesEpoch).toBe(state.chains.ethereum.tradesEpoch);
    // Even with nothing to clear the epoch advances: a request still in flight predates the reset.
    const again = reduce(cleared, { type: 'clear_trades', chain: 'solana' });
    expect(again.chains.solana.tradesEpoch).toBe(cleared.chains.solana.tradesEpoch + 1);
  });

  it('keeps a bounded, de-duplicated error list and dismisses by id', () => {
    let state = initialState();
    for (let i = 0; i < 8; i += 1) {
      state = reduce(state, {
        type: 'error',
        source: 'GET /api/x',
        message: `boom ${String(i % 6)}`,
      });
    }
    expect(state.errors.length).toBeLessThanOrEqual(5);
    expect(new Set(state.errors.map((e) => e.message)).size).toBe(state.errors.length);
    const first = state.errors[0];
    if (first === undefined) throw new Error('expected an error');
    state = reduce(state, { type: 'dismiss_error', id: first.id });
    expect(state.errors.find((e) => e.id === first.id)).toBeUndefined();
  });

  it('tracks pending flags and per-pattern pending ids', () => {
    let state = initialState();
    state = reduce(state, { type: 'pending', key: 'mining', value: true });
    expect(state.pending.mining).toBe(true);
    state = reduce(state, { type: 'pending_pattern', id: 'a', value: true });
    state = reduce(state, { type: 'pending_pattern', id: 'b', value: true });
    state = reduce(state, { type: 'pending_pattern', id: 'a', value: false });
    expect(state.pending.patternIds).toEqual(['b']);
  });

  it('stores config, models, trades and the last mine run', () => {
    let state = initialState();
    state = reduce(state, { type: 'config', config: config() });
    expect(state.config?.llm.enabled).toBe(true);
    state = reduce(state, { type: 'trades', chain: 'ethereum', trades: [TRADE] });
    expect(state.chains.ethereum.trades).toEqual([TRADE]);
    expect(state.chains.solana.trades).toEqual([]);
    const run = {
      ts: T0,
      model: 'm',
      refusal: null,
      trialsEvaluated: 3,
      usage: null,
      patternCount: 1,
      error: null,
    };
    state = reduce(state, { type: 'mine_result', run });
    expect(state.lastMineRun).toBe(run);
  });
});

describe('derived helpers', () => {
  it('maps feed statuses to a data source', () => {
    expect(deriveDataSource([])).toBe('down');
    expect(deriveDataSource(FEEDS)).toBe('simulated');
    expect(deriveDataSource(LIVE_FEEDS)).toBe('live');
    expect(deriveDataSource([...LIVE_FEEDS, ...FEEDS])).toBe('mixed');
    expect(deriveDataSource(LIVE_FEEDS.map((f) => ({ ...f, health: 'down' as const })))).toBe(
      'down',
    );
    expect(deriveDataSource([...FEEDS, { ...LIVE_FEEDS[0]!, health: 'down' }])).toBe('simulated');
    expect(deriveDataSource([{ ...FEEDS[0]!, source: 'replay' }])).toBe('simulated');
  });

  it('falls back to the health source when no feed status is known', () => {
    let state = initialState();
    expect(dataSourceFor(state)).toBe('down');
    state = reduce(state, {
      type: 'health',
      health: health({
        chains: { solana: { source: 'live', feeds: [] }, ethereum: { source: 'mixed', feeds: [] } },
      }),
    });
    expect(dataSourceFor(state)).toBe('live');
    expect(dataSourceFor(state, 'ethereum')).toBe('mixed');
  });

  it('orders quotes and ranks opportunities by net bps', () => {
    const slice = applyEnvelope(emptyChainSlice(), env('quotes', SOLANA_QUOTES));
    const order = (id: string): number => ['binance', 'raydium', 'orca'].indexOf(id);
    expect(sortedQuotes(slice, order).map((q) => q.venue)).toEqual(['binance', 'raydium', 'orca']);
    const low = { ...OPPORTUNITY, buyVenue: 'orca', sellVenue: 'raydium', netBps: 1 };
    const ranked = rankedOpportunities({ ...slice, opportunities: [low, OPPORTUNITY] });
    expect(ranked.map((o) => o.netBps)).toEqual([8.3, 1]);
  });
});

describe('createStore', () => {
  it('notifies subscribers only when the state changes', () => {
    const store = createStore();
    let n = 0;
    const unsubscribe = store.subscribe(() => {
      n += 1;
    });
    store.dispatch({ type: 'select_chain', chain: 'solana' });
    expect(n).toBe(0);
    store.dispatch({ type: 'select_chain', chain: 'ethereum' });
    expect(n).toBe(1);
    unsubscribe();
    store.dispatch({ type: 'select_chain', chain: 'solana' });
    expect(n).toBe(1);
    expect(store.getState().chain).toBe('solana');
  });
});
