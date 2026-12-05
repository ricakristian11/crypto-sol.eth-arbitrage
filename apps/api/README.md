# @arb/api

Fastify 5 REST + WebSocket server and the orchestrator (ARCHITECTURE §6): one `ChainRuntime` per
chain (FeedManager → opportunities → history → features → ridge signal → gate → paper engine) on a
timer, a `PatternRegistry` for LLM-mined rules, and a `Hub` that broadcasts to the dashboard.
Paper trading only: no keys, no signing, nothing is ever sent to a chain.

## Commands (from the repo root)

| command                            | what it does                                                                    |
| ---------------------------------- | ------------------------------------------------------------------------------- |
| `pnpm --filter @arb/api dev`       | `tsx watch src/main.ts` (reads `apps/api/.env`, then the root `.env`; dev)      |
| `pnpm --filter @arb/api start:dev` | what `playwright.config.ts` runs: `tsx src/main.ts` (simulated feeds, mock LLM) |
| `pnpm --filter @arb/api build`     | esbuild bundle → `dist/server.js` (workspace packages inlined, deps external)   |
| `pnpm --filter @arb/api start`     | `node dist/server.js` (Docker image entry point)                                |
| `pnpm --filter @arb/api test`      | vitest, no network: simulated feeds, mock provider, fixed seed, fake clock      |

Environment: every variable, its default per `APP_ENV` and the prod rules are in
`docs/ENVIRONMENTS.md`; `src/config.ts` parses them once with zod and fails fast with one aggregated
message. Extra variables read here: `DATA_DIR` (root that `HISTORY_DIR`, `REPLAY_FILE` and
`PATTERNS_FILE` must stay inside; default `data`, and the other two default to `<DATA_DIR>/history`
and `<DATA_DIR>/patterns.json`), `PATTERNS_FILE` (JSON persistence of the pattern registry, empty = off), `WEB_DIST` (serve the built dashboard), `TRUST_PROXY` (ALB/VPC CIDRs),
`WS_MAX_CONNECTIONS` (100), `WS_MAX_CONNECTIONS_PER_IP` (5), `ALLOW_SIMULATED_IN_PROD`,
`HISTORY_RETENTION_DAYS` (7; recorder files older than that are deleted at start and at each UTC
day rollover, 0 = keep forever).
`GET /api/config` is the redacted public view; keys never leave the process.

## Endpoints (JSON; `?chain=solana|ethereum` defaults to the active chain)

| method/path                                   | body / query                               | returns (`@arb/core/wire`)                                                                               |
| --------------------------------------------- | ------------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| `GET /api/health`                             |                                            | `HealthWire`: feeds per chain, data source, env, llm                                                     |
| `GET /api/config`                             |                                            | `PublicConfigWire`                                                                                       |
| `GET` / `PUT /api/chain`                      | `{ chain }`                                | `ChainWire` (both chains always run; this is the view)                                                   |
| `GET /api/prices`                             | `?chain=`                                  | `VenueQuoteWire[]` (every quote badged `source`)                                                         |
| `GET /api/opportunities`                      | `?chain=`                                  | ranked `OpportunityViewWire[]` with fees + gate                                                          |
| `GET /api/paper/state`                        | `?chain=`                                  | `PaperStateWire`                                                                                         |
| `GET /api/paper/trades`                       | `?chain=&limit=` ≤ 1000                    | `PaperTradeWire[]`                                                                                       |
| `PUT /api/paper/settings`                     | `{ notionalUsd?, minNetBps?, autoTrade? }` | `PaperSettingsWire`; `notionalUsd` must equal `NOTIONAL_USD` (quotes are priced for that size), else 400 |
| `POST /api/paper/reset`                       | `{}`                                       | `PaperStateWire`                                                                                         |
| `GET /api/signals`                            | `?chain=`                                  | `SignalsWire` (coefficients, OOS metrics, last pred)                                                     |
| `GET /api/patterns`                           | `?chain=`                                  | `PatternWire[]` (candidate / active / rejected + score)                                                  |
| `POST /api/patterns/mine`                     | `{ model? }`                               | `MineResponse` (`src/runtime/mineResponse.ts`); 403 prod, 429 per-IP bucket + budget, 409 run in flight  |
| `PUT /api/patterns/:id`                       | `{ active }`                               | `PatternWire`; 409 when the backtest bar is not met                                                      |
| `GET /api/models`, `PUT /api/models/selected` | `{ model }`                                | `ModelsWire`; 403 in prod                                                                                |

Errors are `{ error: { code, message, issues? } }` with no stack traces; unknown routes 404, wrong
methods 405 with `Allow`, bodies > 16 KiB 413, non-JSON bodies 415. Every response carries CSP,
`X-Content-Type-Options`, `X-Frame-Options: DENY`, `Referrer-Policy`, `Permissions-Policy` (+ HSTS
outside dev). CORS origin comes from `CORS_ORIGIN` only. With `WEB_DIST` the dashboard is served from
that directory (root pinned, dotfiles ignored, SPA fallback to `index.html` for non-`/api` GETs).

## WebSocket `/ws`

Client sends `{ "type": "hello", "chain"?: "solana" | "ethereum" }` (any other message, invalid JSON
or a binary frame closes the socket with 1003; more than 10 msg/s closes with 1008; frames > 64 KiB
with 1009; no hello within 10 s closes with 1008; two missed pongs terminates; a socket closed for
cause or refused at a cap is ignored from then on and terminated after 1 s). Server answers with
a `snapshot` envelope and then streams `{ type, chain, ts, payload }` with `type ∈ quotes | opportunities`
(once per tick) `| trade | paper_state | feed_status | signals | patterns | chain_changed`, all
validated against `WsEnvelopeSchema` in tests. A client without a chain follows the active chain.

## Shutdown

`SIGTERM`/`SIGINT` run `app.close()` (`src/shutdown.ts`). Its `preClose` hooks close the hub (1001 to
every client, `terminate()` after 1 s) and stop the orchestrator, so the recorder's queued appends and
the last `patterns.json` save are awaited before, and independently of, the HTTP drain. In-flight
requests then get 3 s (`HTTP_DRAIN_GRACE_MS`); a mining call still waiting on the provider is cut off
and its late result is dropped. The process exits 0. A close that has not finished after 10 s stops
the state once more (bounded to 2 s), logs `shutdown timed out` and exits 1.

## How prod differs

`APP_ENV=prod` never imports `@arb/llm` (dynamic import behind `config.llmEnabled`, asserted by a
loader spy in tests); `LLM_ENABLED=true` is rejected; `GATE_MODE` is forced to `lr`; `FEEDS=simulated`
is rejected unless `ALLOW_SIMULATED_IN_PROD=true`; `FEEDS_FALLBACK` must be `none` (a down feed is
shown as down); `CORS_ORIGIN` is required and may not be `*`; mining and model routes answer 403
before any other work; logs are JSON at `info`. `--disallow-code-generation-from-strings` is not
used: Fastify's router compiles param objects with `new Function` (the API itself passes no schemas).
