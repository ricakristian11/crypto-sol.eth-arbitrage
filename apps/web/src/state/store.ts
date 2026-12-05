/**
 * Dashboard state: one slice per chain (quotes, opportunities, paper state, trades, patterns,
 * signals, feed statuses, price history) plus app-level config, connection status and surfaced
 * errors. A pure reducer handles WebSocket envelopes and REST results; React reads the store
 * through `useSyncExternalStore`. No dependencies beyond React and the wire types.
 */
import { createContext, useContext, useSyncExternalStore } from 'react';
import type { Chain } from '@arb/core';
import type {
  FeedStatusWire,
  HealthWire,
  ModelsWire,
  OpportunityViewWire,
  PaperStateWire,
  PaperTradeWire,
  PatternWire,
  PublicConfigWire,
  SignalsWire,
  VenueQuoteWire,
  WsEnvelope,
} from '@arb/core/wire';

export const CHAINS: readonly Chain[] = ['solana', 'ethereum'];

export type DataSource = 'live' | 'simulated' | 'mixed' | 'down';
export type ConnectionStatus = 'connecting' | 'open' | 'reconnecting' | 'closed';

/** One row per quotes tick: the mid of every venue that quoted in that tick. */
export interface PriceRow {
  ts: number;
  mids: Record<string, number>;
}

export interface ChainSlice {
  quotes: Record<string, VenueQuoteWire>;
  opportunities: OpportunityViewWire[];
  paperState: PaperStateWire | null;
  trades: PaperTradeWire[];
  /**
   * Counts ledger epochs seen by this client: it advances on `clear_trades` (own reset) and when a
   * paper state reveals a reset by someone else or an API restart. A REST response requested in an
   * earlier epoch describes a ledger that no longer exists.
   */
  tradesEpoch: number;
  patterns: PatternWire[];
  signals: SignalsWire | null;
  feeds: FeedStatusWire[];
  /** Server time of `feeds`: the envelope ts of a snapshot / feed_status, or `health.ts`. */
  feedsTs: number | null;
  priceHistory: PriceRow[];
  lastTs: number | null;
}

export interface MineUsage {
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number | null;
}

/** Outcome of the last `POST /api/patterns/mine` (shown in the patterns panel). */
export interface MineRun {
  ts: number;
  model: string | null;
  refusal: string | null;
  trialsEvaluated: number | null;
  usage: MineUsage | null;
  patternCount: number;
  error: string | null;
}

export interface UiError {
  id: number;
  ts: number;
  source: string;
  message: string;
}

export interface Pending {
  chain: boolean;
  settings: boolean;
  reset: boolean;
  model: boolean;
  mining: boolean;
  patternIds: string[];
}

export interface AppState {
  chain: Chain;
  chains: Record<Chain, ChainSlice>;
  config: PublicConfigWire | null;
  health: HealthWire | null;
  models: ModelsWire | null;
  connection: ConnectionStatus;
  errors: UiError[];
  lastMineRun: MineRun | null;
  pending: Pending;
}

export const PRICE_HISTORY_MINUTES = 60;
export const PRICE_HISTORY_MAX_ROWS = 3_600;
export const TRADES_MAX = 500;
export const ERRORS_MAX = 5;

export function emptyChainSlice(): ChainSlice {
  return {
    quotes: {},
    opportunities: [],
    paperState: null,
    trades: [],
    tradesEpoch: 0,
    patterns: [],
    signals: null,
    feeds: [],
    feedsTs: null,
    priceHistory: [],
    lastTs: null,
  };
}

export function initialState(chain: Chain = 'solana'): AppState {
  return {
    chain,
    chains: { solana: emptyChainSlice(), ethereum: emptyChainSlice() },
    config: null,
    health: null,
    models: null,
    connection: 'connecting',
    errors: [],
    lastMineRun: null,
    pending: {
      chain: false,
      settings: false,
      reset: false,
      model: false,
      mining: false,
      patternIds: [],
    },
  };
}

export type Action =
  | { type: 'envelope'; envelope: WsEnvelope }
  | { type: 'select_chain'; chain: Chain }
  | { type: 'config'; config: PublicConfigWire }
  | { type: 'health'; health: HealthWire }
  | { type: 'models'; models: ModelsWire }
  | { type: 'trades'; chain: Chain; trades: PaperTradeWire[] }
  | { type: 'clear_trades'; chain: Chain }
  | { type: 'connection'; status: ConnectionStatus }
  | { type: 'error'; source: string; message: string }
  | { type: 'dismiss_error'; id: number }
  | { type: 'pending'; key: Exclude<keyof Pending, 'patternIds'>; value: boolean }
  | { type: 'pending_pattern'; id: string; value: boolean }
  | { type: 'mine_result'; run: MineRun };

let errorSeq = 0;

function pushPriceRow(
  history: PriceRow[],
  ts: number,
  quotes: readonly VenueQuoteWire[],
): PriceRow[] {
  if (quotes.length === 0) return history;
  const mids: Record<string, number> = {};
  for (const q of quotes) mids[q.venue] = q.mid;
  const last = history[history.length - 1];
  let next: PriceRow[];
  if (last?.ts === ts) {
    next = [...history.slice(0, -1), { ts, mids: { ...last.mids, ...mids } }];
  } else if (last !== undefined && ts < last.ts) {
    // Out-of-order (REST after WS): keep the newer row, ignore the stale one.
    return history;
  } else {
    next = [...history, { ts, mids }];
  }
  const cutoff = ts - PRICE_HISTORY_MINUTES * 60_000;
  let start = 0;
  while (start < next.length && (next[start]?.ts ?? ts) < cutoff) start += 1;
  if (next.length - start > PRICE_HISTORY_MAX_ROWS) start = next.length - PRICE_HISTORY_MAX_ROWS;
  return start > 0 ? next.slice(start) : next;
}

function mergeQuotes(
  current: Record<string, VenueQuoteWire>,
  quotes: readonly VenueQuoteWire[],
): Record<string, VenueQuoteWire> {
  // The payload (a WS tick, a snapshot or GET /api/prices) is the complete list of effective quotes
  // of the chain: a venue it omits has been withdrawn (FeedManager drops the quote of a down venue),
  // so it must leave the map too. For a venue that is present the newer quote wins, which keeps a
  // late REST response from overwriting a fresher WS tick.
  const next: Record<string, VenueQuoteWire> = {};
  for (const q of quotes) {
    const prev = current[q.venue];
    next[q.venue] = prev !== undefined && prev.ts > q.ts ? prev : q;
  }
  return next;
}

function mergeTrade(trades: PaperTradeWire[], trade: PaperTradeWire): PaperTradeWire[] {
  const without = trades.filter((t) => t.id !== trade.id);
  const next = [trade, ...without].sort((a, b) => b.ts - a.ts || b.id.localeCompare(a.id));
  return next.length > TRADES_MAX ? next.slice(0, TRADES_MAX) : next;
}

function mergeTrades(current: PaperTradeWire[], incoming: PaperTradeWire[]): PaperTradeWire[] {
  const byId = new Map<string, PaperTradeWire>();
  for (const t of current) byId.set(t.id, t);
  for (const t of incoming) byId.set(t.id, t);
  const next = [...byId.values()].sort((a, b) => b.ts - a.ts || b.id.localeCompare(a.id));
  return next.length > TRADES_MAX ? next.slice(0, TRADES_MAX) : next;
}

/**
 * The trade log after a paper state (snapshot / paper_state) arrived. Normally `lastTrades`, a
 * capped tail of the server's log, is merged into the rows the client holds. When the state belongs
 * to a new ledger epoch (a reset by any client, or an API restart) the old rows are not in the
 * server's ledger any more and merging would keep them next to the new ones, so the log is replaced.
 * A new epoch shows as one of:
 *  - the server's trade count went down;
 *  - the client would hold more trades than the server has settled in total;
 *  - an id the client knows comes back with another timestamp (ids restart with the process).
 */
function reconcileTrades(
  slice: ChainSlice,
  state: PaperStateWire,
): Pick<ChainSlice, 'trades' | 'tradesEpoch'> {
  const total = state.metrics.trades;
  const known = new Map<string, number>();
  for (const t of slice.trades) known.set(t.id, t.ts);
  const reused = state.lastTrades.some((t) => {
    const ts = known.get(t.id);
    return ts !== undefined && ts !== t.ts;
  });
  const merged = mergeTrades(slice.trades, state.lastTrades);
  const shrank = slice.paperState !== null && total < slice.paperState.metrics.trades;
  if (!reused && !shrank && merged.length <= total) {
    return { trades: merged, tradesEpoch: slice.tradesEpoch };
  }
  return { trades: mergeTrades([], state.lastTrades), tradesEpoch: slice.tradesEpoch + 1 };
}

export function applyEnvelope(slice: ChainSlice, envelope: WsEnvelope): ChainSlice {
  const lastTs = Math.max(slice.lastTs ?? 0, envelope.ts);
  switch (envelope.type) {
    case 'snapshot': {
      const p = envelope.payload;
      return {
        quotes: mergeQuotes({}, p.quotes),
        opportunities: p.opportunities,
        paperState: p.paperState,
        ...reconcileTrades(slice, p.paperState),
        patterns: p.patterns,
        signals: p.signals,
        feeds: p.feeds,
        feedsTs: envelope.ts,
        priceHistory: pushPriceRow(slice.priceHistory, envelope.ts, p.quotes),
        lastTs,
      };
    }
    case 'quotes':
      return {
        ...slice,
        quotes: mergeQuotes(slice.quotes, envelope.payload),
        priceHistory: pushPriceRow(slice.priceHistory, envelope.ts, envelope.payload),
        lastTs,
      };
    case 'opportunities':
      return { ...slice, opportunities: envelope.payload, lastTs };
    case 'trade':
      return { ...slice, trades: mergeTrade(slice.trades, envelope.payload), lastTs };
    case 'paper_state':
      return {
        ...slice,
        paperState: envelope.payload,
        ...reconcileTrades(slice, envelope.payload),
        lastTs,
      };
    case 'feed_status':
      return { ...slice, feeds: envelope.payload, feedsTs: envelope.ts, lastTs };
    case 'patterns':
      return { ...slice, patterns: envelope.payload, lastTs };
    case 'signals':
      return { ...slice, signals: envelope.payload, lastTs };
    case 'chain_changed':
      return slice;
  }
}

export function reduce(state: AppState, action: Action): AppState {
  switch (action.type) {
    case 'envelope': {
      const env = action.envelope;
      if (env.type === 'chain_changed') {
        return env.payload.chain === state.chain ? state : { ...state, chain: env.payload.chain };
      }
      const slice = state.chains[env.chain];
      const next = applyEnvelope(slice, env);
      return next === slice ? state : { ...state, chains: { ...state.chains, [env.chain]: next } };
    }
    case 'select_chain':
      return state.chain === action.chain ? state : { ...state, chain: action.chain };
    case 'config':
      return { ...state, config: action.config };
    case 'health': {
      // Health carries the feed statuses of every chain and is the only source of them while the
      // socket is down (REST fallback polling), so it replaces what the slice holds unless a
      // snapshot / feed_status envelope with a later server time already did.
      const chains = { ...state.chains };
      for (const chain of CHAINS) {
        const entry = action.health.chains[chain];
        const slice = chains[chain];
        if (entry !== undefined && (slice.feedsTs === null || action.health.ts >= slice.feedsTs)) {
          chains[chain] = { ...slice, feeds: entry.feeds, feedsTs: action.health.ts };
        }
      }
      return { ...state, health: action.health, chains };
    }
    case 'models':
      return { ...state, models: action.models };
    case 'trades': {
      const slice = state.chains[action.chain];
      return {
        ...state,
        chains: {
          ...state.chains,
          [action.chain]: { ...slice, trades: mergeTrades(slice.trades, action.trades) },
        },
      };
    }
    case 'clear_trades': {
      // After POST /api/paper/reset: the server's ledger is empty, so the merged list must not keep
      // the previous epoch's rows next to the new ones. The epoch advances even when there is
      // nothing to clear, so a REST poll still in flight (sent before the reset) is recognised as
      // stale by `refreshChain` and cannot bring the old rows back.
      const slice = state.chains[action.chain];
      const next = { ...slice, trades: [], tradesEpoch: slice.tradesEpoch + 1 };
      return { ...state, chains: { ...state.chains, [action.chain]: next } };
    }
    case 'connection':
      return state.connection === action.status ? state : { ...state, connection: action.status };
    case 'error': {
      errorSeq += 1;
      const err: UiError = {
        id: errorSeq,
        ts: Date.now(),
        source: action.source,
        message: action.message,
      };
      const errors = [err, ...state.errors.filter((e) => e.message !== err.message)];
      return { ...state, errors: errors.slice(0, ERRORS_MAX) };
    }
    case 'dismiss_error':
      return { ...state, errors: state.errors.filter((e) => e.id !== action.id) };
    case 'pending':
      return { ...state, pending: { ...state.pending, [action.key]: action.value } };
    case 'pending_pattern': {
      const ids = state.pending.patternIds.filter((id) => id !== action.id);
      return {
        ...state,
        pending: { ...state.pending, patternIds: action.value ? [...ids, action.id] : ids },
      };
    }
    case 'mine_result':
      return { ...state, lastMineRun: action.run };
  }
}

// ---- derived helpers ----

/**
 * LIVE when every reporting feed is live, SIMULATED when every reporting feed is simulated or
 * replay, MIXED when both kinds report, DOWN when no feed is up (or none is known).
 */
export function deriveDataSource(feeds: readonly FeedStatusWire[]): DataSource {
  const up = feeds.filter((f) => f.health !== 'down');
  if (up.length === 0) return 'down';
  const live = up.some((f) => f.source === 'live');
  const synthetic = up.some((f) => f.source !== 'live');
  if (live && synthetic) return 'mixed';
  return live ? 'live' : 'simulated';
}

export function dataSourceFor(state: AppState, chain: Chain = state.chain): DataSource {
  const feeds = state.chains[chain].feeds;
  if (feeds.length > 0) return deriveDataSource(feeds);
  const fromHealth = state.health?.chains[chain]?.source;
  return fromHealth ?? 'down';
}

export function sortedQuotes(slice: ChainSlice, order: (id: string) => number): VenueQuoteWire[] {
  return Object.values(slice.quotes).sort(
    (a, b) => order(a.venue) - order(b.venue) || a.venue.localeCompare(b.venue),
  );
}

/** One line of the venue table: the venue's effective quote (if it has one) and its feed status. */
export interface VenueRow {
  venue: string;
  quote: VenueQuoteWire | null;
  feed: FeedStatusWire | null;
}

/**
 * Every venue that quotes, plus every venue feed (`cex` / `dex`; status ids are venue ids) that has
 * no effective quote, so a venue the server withdrew stays visible with its health instead of
 * vanishing. `sim` / `replay` statuses describe a generator, not a venue, and get no row.
 */
export function venueRows(
  quotes: readonly VenueQuoteWire[],
  feeds: readonly FeedStatusWire[],
  order: (id: string) => number,
): VenueRow[] {
  const feedById = new Map<string, FeedStatusWire>();
  for (const f of feeds) feedById.set(f.id, f);
  const rows = new Map<string, VenueRow>();
  for (const q of quotes) {
    rows.set(q.venue, { venue: q.venue, quote: q, feed: feedById.get(q.venue) ?? null });
  }
  for (const f of feeds) {
    if (rows.has(f.id) || (f.kind !== 'cex' && f.kind !== 'dex')) continue;
    rows.set(f.id, { venue: f.id, quote: null, feed: f });
  }
  return [...rows.values()].sort(
    (a, b) => order(a.venue) - order(b.venue) || a.venue.localeCompare(b.venue),
  );
}

export function rankedOpportunities(slice: ChainSlice): OpportunityViewWire[] {
  return [...slice.opportunities].sort((a, b) => b.netBps - a.netBps);
}

export function isPatternPending(state: AppState, id: string): boolean {
  return state.pending.patternIds.includes(id);
}

// ---- store ----

export interface Store {
  getState: () => AppState;
  dispatch: (action: Action) => void;
  subscribe: (listener: () => void) => () => void;
}

export function createStore(initial: AppState = initialState()): Store {
  let state = initial;
  const listeners = new Set<() => void>();
  return {
    getState: () => state,
    dispatch: (action) => {
      const next = reduce(state, action);
      if (next === state) return;
      state = next;
      for (const l of listeners) l();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export const StoreContext = createContext<Store | null>(null);

export function useStore(): Store {
  const store = useContext(StoreContext);
  if (store === null) throw new Error('StoreContext.Provider is missing');
  return store;
}

/** Select from the store; the selector must return a value that is stable across unrelated updates. */
export function useSelector<T>(selector: (state: AppState) => T): T {
  const store = useStore();
  return useSyncExternalStore(
    store.subscribe,
    () => selector(store.getState()),
    () => selector(store.getState()),
  );
}

export function useAppState(): AppState {
  return useSelector((s) => s);
}

export function useChainSlice(): ChainSlice {
  return useSelector((s) => s.chains[s.chain]);
}
