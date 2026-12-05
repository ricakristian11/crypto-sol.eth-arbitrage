/**
 * Side-effecting actions: REST calls that feed results (or errors) into the store. Components call
 * these with `void action(...)`; nothing here throws.
 */
import type { Chain } from '@arb/core';
import type { PaperSettingsPatchWire, VenueQuoteWire, WsEnvelope } from '@arb/core/wire';
import * as api from './api.js';
import type { ApiResult } from './api.js';
import type { Pending, Store } from './store.js';

function surface<T>(store: Store, source: string, result: ApiResult<T>): T | null {
  if (result.ok) return result.data;
  store.dispatch({ type: 'error', source, message: result.error.message });
  return null;
}

async function withPending(
  store: Store,
  key: Exclude<keyof Pending, 'patternIds'>,
  fn: () => Promise<void>,
): Promise<void> {
  store.dispatch({ type: 'pending', key, value: true });
  try {
    await fn();
  } finally {
    store.dispatch({ type: 'pending', key, value: false });
  }
}

/** Newest quote timestamp in a /api/prices payload (server time), or null when it is empty. */
function serverTs(quotes: readonly VenueQuoteWire[] | null): number | null {
  if (quotes === null || quotes.length === 0) return null;
  let max = Number.NEGATIVE_INFINITY;
  for (const q of quotes) if (q.ts > max) max = q.ts;
  return Number.isFinite(max) ? max : null;
}

/** Reload everything the view of one chain shows via REST (also used while the socket is down). */
export async function refreshChain(store: Store, chain: Chain): Promise<void> {
  const llmEnabled = store.getState().config?.llm.enabled ?? true;
  const ledgerEpoch = store.getState().chains[chain].tradesEpoch;
  const [prices, opportunities, paperState, trades, signals, patterns] = await Promise.all([
    api.getPrices(chain),
    api.getOpportunities(chain),
    api.getPaperState(chain),
    api.getPaperTrades(chain),
    api.getSignals(chain),
    llmEnabled ? api.getPatterns(chain) : Promise.resolve(null),
  ]);
  const quotes = surface(store, 'GET /api/prices', prices);
  // Stamp REST rows with server time (the newest quote ts), as the socket does: a client clock
  // ahead of the server would otherwise make every later WS tick look out of order and freeze the
  // price chart for the skew duration after each reconnect.
  const ts = serverTs(quotes) ?? Date.now();
  if (quotes !== null) {
    store.dispatch({ type: 'envelope', envelope: { type: 'quotes', chain, ts, payload: quotes } });
  }
  const opps = surface(store, 'GET /api/opportunities', opportunities);
  if (opps !== null) {
    store.dispatch({
      type: 'envelope',
      envelope: { type: 'opportunities', chain, ts, payload: opps },
    });
  }
  // The ledger was reset (here or by another client) while these requests were in flight: the paper
  // state and trade list describe the previous epoch and would put its rows back. Drop them; the
  // reset's own refresh, the next poll or the next WS paper_state delivers the current ledger.
  const sameLedger = store.getState().chains[chain].tradesEpoch === ledgerEpoch;
  const paper = surface(store, 'GET /api/paper/state', paperState);
  if (paper !== null && sameLedger) {
    store.dispatch({
      type: 'envelope',
      envelope: { type: 'paper_state', chain, ts, payload: paper },
    });
  }
  const tradeList = surface(store, 'GET /api/paper/trades', trades);
  if (tradeList !== null && sameLedger) {
    store.dispatch({ type: 'trades', chain, trades: tradeList });
  }
  const sig = surface(store, 'GET /api/signals', signals);
  if (sig !== null) {
    store.dispatch({ type: 'envelope', envelope: { type: 'signals', chain, ts, payload: sig } });
  }
  if (patterns !== null) {
    const list = surface(store, 'GET /api/patterns', patterns);
    if (list !== null) {
      store.dispatch({
        type: 'envelope',
        envelope: { type: 'patterns', chain, ts, payload: list },
      });
    }
  }
}

export async function refreshHealth(store: Store): Promise<void> {
  const health = surface(store, 'GET /api/health', await api.getHealth());
  if (health !== null) store.dispatch({ type: 'health', health });
}

export async function refreshModels(store: Store): Promise<void> {
  const models = surface(store, 'GET /api/models', await api.getModels());
  if (models !== null) store.dispatch({ type: 'models', models });
}

/** Initial load: config (selects the active chain), health, models (dev/beta), then the chain view. */
export async function bootstrap(store: Store): Promise<void> {
  const [configRes, healthRes] = await Promise.all([api.getConfig(), api.getHealth()]);
  const config = surface(store, 'GET /api/config', configRes);
  if (config !== null) {
    store.dispatch({ type: 'config', config });
    store.dispatch({ type: 'select_chain', chain: config.activeChain });
  }
  const health = surface(store, 'GET /api/health', healthRes);
  if (health !== null) store.dispatch({ type: 'health', health });
  if (config?.llm.enabled === true) await refreshModels(store);
  await refreshChain(store, store.getState().chain);
}

export interface ChainSink {
  setChain(chain: Chain): void;
}

/**
 * Loads the public config when it is still missing, i.e. when the request in `bootstrap` failed
 * (the API was still booting behind the dev proxy, or a load balancer answered one 502). Nothing
 * else delivers the config, so without this retry the patterns panel would wait for it forever and
 * the model picker and miner would never render. Called on a timer while `config` is null
 * (`usePolling`); does what bootstrap would have done with the config: apply the server's active
 * chain (re-hello and refill the view when it differs) and load the models in dev/beta.
 */
export async function ensureConfig(store: Store, socket?: ChainSink): Promise<void> {
  if (store.getState().config !== null) return;
  const config = surface(store, 'GET /api/config', await api.getConfig());
  // A concurrent call (or bootstrap) may have delivered it while this request was in flight.
  if (config === null || store.getState().config !== null) return;
  store.dispatch({ type: 'config', config });
  const tasks: Promise<void>[] = [];
  if (store.getState().chain !== config.activeChain) {
    store.dispatch({ type: 'select_chain', chain: config.activeChain });
    socket?.setChain(config.activeChain);
    tasks.push(refreshChain(store, config.activeChain));
  }
  if (config.llm.enabled) tasks.push(refreshModels(store));
  await Promise.all(tasks);
}

/**
 * What the socket client does with every valid envelope: feed it to the store and, when it is a
 * `chain_changed` to a chain this client is not showing (another client switched the active chain),
 * follow it: re-hello for the new chain and refill the view over REST.
 */
export async function receiveEnvelope(
  store: Store,
  envelope: WsEnvelope,
  socket: ChainSink,
): Promise<void> {
  const before = store.getState().chain;
  store.dispatch({ type: 'envelope', envelope });
  if (envelope.type === 'chain_changed' && envelope.payload.chain !== before) {
    socket.setChain(envelope.payload.chain);
    await refreshChain(store, envelope.payload.chain);
  }
}

/** Switch the view immediately, tell the API (`PUT /api/chain`) and the socket, then refresh. */
export async function switchChain(store: Store, chain: Chain, socket?: ChainSink): Promise<void> {
  if (store.getState().chain === chain) return;
  store.dispatch({ type: 'select_chain', chain });
  socket?.setChain(chain);
  await withPending(store, 'chain', async () => {
    const result = await api.putChain(chain);
    if (!result.ok) {
      store.dispatch({ type: 'error', source: 'PUT /api/chain', message: result.error.message });
    }
    await refreshChain(store, chain);
  });
}

export async function selectModel(store: Store, model: string): Promise<void> {
  await withPending(store, 'model', async () => {
    const result = await api.putSelectedModel(model);
    if (!result.ok) {
      store.dispatch({
        type: 'error',
        source: 'PUT /api/models/selected',
        message: result.error.message,
      });
      return;
    }
    const [config, models] = await Promise.all([api.getConfig(), api.getModels()]);
    const cfg = surface(store, 'GET /api/config', config);
    if (cfg !== null) store.dispatch({ type: 'config', config: cfg });
    const m = surface(store, 'GET /api/models', models);
    if (m !== null) store.dispatch({ type: 'models', models: m });
  });
}

export async function savePaperSettings(
  store: Store,
  chain: Chain,
  patch: PaperSettingsPatchWire,
): Promise<void> {
  await withPending(store, 'settings', async () => {
    const result = await api.putPaperSettings(chain, patch);
    if (!result.ok) {
      store.dispatch({
        type: 'error',
        source: 'PUT /api/paper/settings',
        message: result.error.message,
      });
      return;
    }
    const paper = surface(store, 'GET /api/paper/state', await api.getPaperState(chain));
    if (paper !== null) {
      store.dispatch({
        type: 'envelope',
        envelope: { type: 'paper_state', chain, ts: Date.now(), payload: paper },
      });
    }
  });
}

export async function resetPaper(store: Store, chain: Chain): Promise<void> {
  await withPending(store, 'reset', async () => {
    const result = await api.postPaperReset(chain);
    if (!result.ok) {
      store.dispatch({
        type: 'error',
        source: 'POST /api/paper/reset',
        message: result.error.message,
      });
      return;
    }
    store.dispatch({ type: 'clear_trades', chain });
    await refreshChain(store, chain);
  });
}

/** Shown when a run was refused but the API sent no refusal text (it always should). */
const REFUSED_WITHOUT_TEXT = 'The model declined to propose rules for this digest.';

export async function mine(store: Store, chain: Chain, model?: string): Promise<void> {
  await withPending(store, 'mining', async () => {
    const result = await api.postMine(chain, model);
    const ts = Date.now();
    if (!result.ok) {
      store.dispatch({
        type: 'error',
        source: 'POST /api/patterns/mine',
        message: result.error.message,
      });
      store.dispatch({
        type: 'mine_result',
        run: {
          ts,
          model: model ?? null,
          refusal: null,
          trialsEvaluated: null,
          usage: null,
          patternCount: 0,
          error: result.error.message,
        },
      });
      return;
    }
    const r = result.data;
    store.dispatch({
      type: 'mine_result',
      run: {
        ts,
        // The model that answered (a fallback may have served the run), not the one requested.
        model: r.model,
        refusal: r.refusal ?? (r.refused === null ? null : REFUSED_WITHOUT_TEXT),
        trialsEvaluated: r.trialsEvaluated,
        usage: {
          inputTokens: r.usage.inputTokens,
          outputTokens: r.usage.outputTokens,
          costUsd: r.costUsd,
        },
        patternCount: r.patterns.length,
        error: null,
      },
    });
    const list = surface(store, 'GET /api/patterns', await api.getPatterns(chain));
    const payload = list ?? (r.patterns.length > 0 ? r.patterns : null);
    if (payload !== null) {
      store.dispatch({ type: 'envelope', envelope: { type: 'patterns', chain, ts, payload } });
    }
  });
}

export async function setPatternActive(
  store: Store,
  chain: Chain,
  id: string,
  active: boolean,
): Promise<void> {
  store.dispatch({ type: 'pending_pattern', id, value: true });
  try {
    const result = await api.putPattern(chain, id, active);
    if (!result.ok) {
      store.dispatch({
        type: 'error',
        source: `PUT /api/patterns/${id}`,
        message: result.error.message,
      });
      return;
    }
    const list = surface(store, 'GET /api/patterns', await api.getPatterns(chain));
    if (list !== null) {
      store.dispatch({
        type: 'envelope',
        envelope: { type: 'patterns', chain, ts: Date.now(), payload: list },
      });
    }
  } finally {
    store.dispatch({ type: 'pending_pattern', id, value: false });
  }
}
