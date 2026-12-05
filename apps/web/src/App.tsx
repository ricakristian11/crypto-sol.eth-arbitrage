/**
 * Page layout (ARCHITECTURE §7): header, notices, then a two-column grid on desktop (exchange area
 * and price chart left; paper, signals and patterns right) that collapses to one column on narrow
 * screens. REST polling fills in while the socket is down.
 */
import { useEffect } from 'react';
import type { ChainSink } from './state/actions.js';
import { ensureConfig, refreshChain, refreshHealth } from './state/actions.js';
import { dataSourceFor, useSelector, useStore } from './state/store.js';
import { ExchangeArea } from './components/ExchangeArea.js';
import { Header } from './components/Header.js';
import { PaperPanel } from './components/PaperPanel.js';
import { PatternsPanel } from './components/PatternsPanel.js';
import { PriceChart } from './components/PriceChart.js';
import { SignalsPanel } from './components/SignalsPanel.js';

export const FALLBACK_POLL_MS = 5_000;
export const HEALTH_POLL_MS = 15_000;

export function SimulatedNotice() {
  const source = useSelector((s) => dataSourceFor(s));
  const env = useSelector((s) => s.config?.env ?? s.health?.env ?? null);
  if (source !== 'simulated') return null;
  return (
    <p
      className="rounded-lg border border-warning/50 bg-surface-2 px-3 py-2 text-sm text-ink"
      role="status"
      data-testid="simulated-notice"
    >
      Simulated market data ({env ?? 'dev'}): quotes come from the seeded market simulator, not from
      live venues.
    </p>
  );
}

export function ErrorBanner() {
  const store = useStore();
  const errors = useSelector((s) => s.errors);
  if (errors.length === 0) return null;
  return (
    <ul className="m-0 list-none space-y-1 p-0" data-testid="error-banner">
      {errors.map((e) => (
        <li
          key={e.id}
          className="flex items-start justify-between gap-3 rounded-lg border border-critical/40 bg-surface-2 px-3 py-2 text-xs text-ink"
          role="alert"
        >
          <span>
            <span className="font-semibold">{e.source}:</span> {e.message}
          </span>
          <button
            type="button"
            className="btn min-h-6 px-2 py-0 text-[11px]"
            aria-label="Dismiss"
            onClick={() => {
              store.dispatch({ type: 'dismiss_error', id: e.id });
            }}
          >
            Dismiss
          </button>
        </li>
      ))}
    </ul>
  );
}

/**
 * Poll REST while the socket is not open, health periodically (feed statuses, env), and the config
 * for as long as it has not loaded (the one request in `bootstrap` can fail while the API boots).
 */
export function usePolling(socket?: ChainSink) {
  const store = useStore();
  const connection = useSelector((s) => s.connection);
  const chain = useSelector((s) => s.chain);
  const configMissing = useSelector((s) => s.config === null);
  useEffect(() => {
    if (!configMissing) return;
    const id = setInterval(() => {
      void ensureConfig(store, socket);
    }, FALLBACK_POLL_MS);
    return () => {
      clearInterval(id);
    };
  }, [store, socket, configMissing]);
  useEffect(() => {
    if (connection === 'open') return;
    const id = setInterval(() => {
      void refreshChain(store, chain);
    }, FALLBACK_POLL_MS);
    return () => {
      clearInterval(id);
    };
  }, [store, connection, chain]);
  useEffect(() => {
    const id = setInterval(() => {
      void refreshHealth(store);
    }, HEALTH_POLL_MS);
    return () => {
      clearInterval(id);
    };
  }, [store]);
}

export function App({ socket }: { socket?: ChainSink }) {
  usePolling(socket);
  return (
    <div className="mx-auto flex w-full max-w-[1600px] flex-col gap-4 px-4 py-4">
      <Header socket={socket} />
      <SimulatedNotice />
      <ErrorBanner />
      <main className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        <div className="flex min-w-0 flex-col gap-4">
          <ExchangeArea />
          <PriceChart />
        </div>
        <div className="flex min-w-0 flex-col gap-4">
          <PaperPanel />
          <SignalsPanel />
          <PatternsPanel />
        </div>
      </main>
      <footer className="text-[11px] text-muted">
        Paper trading only: nothing here signs or broadcasts a transaction. CEX taker fees are base
        tier as of 2026-10.
      </footer>
    </div>
  );
}
