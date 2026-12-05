# @arb/web

React 19 + Vite 8 + Tailwind 4 dashboard for the paper-trading arbitrage platform (ARCHITECTURE §7). It imports
`@arb/core/wire` at runtime (zod schemas, converters) and `@arb/core` for **types only**; it never loads the
simulator, paper engine or `@arb/llm`.

## Panels

| Panel (test id)                 | Shows                                                                                                                                                                                                                                                                                            |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Header                          | chain segmented control (`chain-switch-solana` / `chain-switch-ethereum`, `PUT /api/chain`), `env-badge`, `data-source-badge` (LIVE / SIMULATED / MIXED / DOWN from feed statuses), `ws-status`, `model-picker` (dev/beta only, `PUT /api/models/selected`)                                      |
| Exchange area (`exchange-area`) | `venue-row-<venueId>`: buy, sell, LP/taker bps, network fee USD, impact bps, age, source chip, quote asset; `opportunity-card` ranked by net bps with gross, every fee line (`fee-*`), net USD/bps, `breakeven`, `execution-class`, `gate-decision` + reasons / LR prediction / matched patterns |
| Price chart (`price-chart`)     | recharts line of mid per venue over the last 60 min (store ring buffer); legend buttons `price-legend-<venueId>` toggle series                                                                                                                                                                   |
| Paper (`paper-panel`)           | stat tiles (`stat-equity`, `stat-pnl`, `stat-trades`, `stat-win-rate`, `stat-drawdown`), `paper-equity` curve (equity or realised PnL), `balances-table`, `trades-table` (`trade-row[data-status]`, `trade-status` chips), settings form + two-step reset (`reset-button` → `reset-confirm-yes`) |
| Signals (`signals-panel`)       | OOS hit rate / MAE / R² / n tiles, last prediction, coefficient bar chart (`signals-coefficients`)                                                                                                                                                                                               |
| Patterns (`patterns-panel`)     | dev/beta: `mine-button` + `mine-model`, `mine-run` (trials, tokens, cost), `refusal-banner`, `pattern-card[data-status]` with name, hypothesis, pretty-printed rule (`pattern-rule`), score, `pattern-activate` toggle; prod: `patterns-disabled` note                                           |

A `quotes` payload is the complete venue set of its chain: a venue it omits (the server withdraws the quote of a
`down` venue) loses its prices at once. As long as the venue still has a feed status it keeps its
`venue-row-<venueId>` row, marked `data-quote="none"`, with dashes instead of prices and a `venue-health` chip
(`down` / `stale` / `live`) instead of the source chip; a venue that still quotes shows `venue-health` next to
its source chip whenever its feed is not `live`.

The two-step reset keeps keyboard focus inside the control: opening the prompt (`reset-confirm`, a
`role="group"` named "Confirm ledger reset") focuses `reset-confirm-no`, and closing it either way returns focus
to `reset-button`, which is `aria-disabled` rather than `disabled` while the reset request runs.

`simulated-notice` appears at the top of the page when the data source is SIMULATED; `error-banner` lists API
errors (dismissable). Dark mode follows `prefers-color-scheme`; all colours are CSS tokens in `src/styles.css`.

## Data flow

- `src/state/api.ts`: typed `fetch` helpers for every §6 endpoint; responses validated with the wire schemas;
  failures come back as `ApiResult` errors and are shown in the UI, never thrown.
- `src/state/socket.ts`: reconnecting WebSocket client (`{origin→ws}/ws`), sends `{ type: 'hello', chain }`,
  validates every frame with `WsEnvelopeSchema`, full-jitter exponential backoff. A staleness watchdog closes a
  socket that delivers no valid envelope for 3 tick intervals (interval learned from consecutive `quotes`
  envelopes; never less than `staleAfterMs` = 15 s, never more than `maxStaleAfterMs` = 180 s, which also applies
  until two ticks were seen; `staleAfterMs: 0` disables it), so a half-open connection becomes `WS reconnecting`
  and REST polling takes over instead of the page freezing on "WS open".
- `src/state/store.ts`: `useSyncExternalStore` store keyed by chain (quotes, opportunities, paper state, trades,
  patterns, signals, feeds, price history) plus config, health, models, connection and errors.
- `src/state/actions.ts`: bootstrap (config → health → models → chain view), chain switch, settings, reset,
  mine, activate. REST polling fills in every 5 s while the socket is not open; health is polled every 15 s.
  Health is the only REST source of feed statuses: a response replaces the statuses of each chain unless a
  WebSocket envelope with a later server time already did, so the data-source badge stays truthful without a
  socket. A `503` from `/api/health` that carries the usual `HealthWire` body is read like a `200` (the state
  is shown); any other failure is listed in `error-banner`. If `GET /api/config` failed at page load it is
  retried every 5 s until it answers (then the server's active chain is applied and the models are loaded), so
  the patterns panel never stays on `patterns-waiting`.

## Dev / prod

- `pnpm --filter @arb/web dev` (port 5173) proxies `/api` and `/ws` to `127.0.0.1:${VITE_API_PORT:-8787}`.
- `pnpm --filter @arb/web build` writes `dist/`, which the API serves in beta/prod (`@fastify/static`).
- `pnpm --filter @arb/web test` runs vitest + jsdom + testing-library; fixtures in `src/__fixtures__/wire.ts` are
  parsed through the wire schemas so they cannot drift from the contract. No test touches the network.
