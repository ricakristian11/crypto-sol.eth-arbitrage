# Environments and configuration

All configuration is read from environment variables, validated once at boot with zod
(`apps/api/src/config.ts`, `ENV_KEYS` lists every variable the API reads; anything else is ignored).
Invalid or missing values fail fast with one aggregated, readable message. Copy one of the
`.env.<env>.example` files (or `.env.example`, the keyless dev profile) to `.env` at the repository root
for local runs. The API loads `.env` from its working directory first (`apps/api` under `pnpm dev`) and
then from the workspace root (the directory holding `pnpm-workspace.yaml`, found by walking up); neither
overrides a variable that is already set, so the shell wins over both files and `apps/api/.env` wins over
the root file. The `api starting` log line lists what was read as `envFiles` (labels only, `none` when no
file was found). Relative paths such as the default `DATA_DIR=data` are resolved against the working
directory, not against the file that set them: `apps/api/data` under `pnpm dev`, `/app/data` in the image.
`packages/feeds` and `packages/llm` never read `process.env`: the API builds their configs.

## `APP_ENV` and what it gates

| Setting                                                                  | `dev`                                                                           | `beta`                                                                            | `prod`                                                                            |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Purpose                                                                  | local development, experiments                                                  | shared pre-production on AWS                                                      | production paper-trading cluster                                                  |
| Default feeds (`FEEDS`)                                                  | `simulated`                                                                     | `live` with `FEEDS_FALLBACK=simulated`                                            | `live`, no fallback                                                               |
| LLM miner (`@arb/llm`)                                                   | enabled (`LLM_PROVIDER` defaults to `mock`), model picker in UI and `LLM_MODEL` | enabled (`LLM_PROVIDER` defaults to `anthropic`), model picker                    | **disabled; package is never imported**                                           |
| Strategy gate                                                            | `lr-or-rules` (configurable)                                                    | `lr-or-rules`                                                                     | `lr` only (fixed)                                                                 |
| `POST /api/patterns/mine`, `GET /api/models`, `PUT /api/models/selected` | allowed                                                                         | allowed                                                                           | 403                                                                               |
| Secrets                                                                  | `.env`                                                                          | AWS Secrets Manager → task env                                                    | AWS Secrets Manager → task env                                                    |
| Logs                                                                     | pretty (`pino-pretty`), level `debug`                                           | JSON, `info`; CloudWatch alarm on `feed_down` lines                               | JSON, `info`; CloudWatch alarms on feed-down and error rate                       |
| CORS                                                                     | `*` (default)                                                                   | `CORS_ORIGIN` required, no wildcard                                               | `CORS_ORIGIN` required, no wildcard                                               |
| HSTS header                                                              | off                                                                             | on                                                                                | on                                                                                |
| `http:` RPC URLs                                                         | allowed                                                                         | private hosts only (RFC 1918, loopback, `*.internal`); public hosts need `https:` | private hosts only (RFC 1918, loopback, `*.internal`); public hosts need `https:` |

Rules enforced in code (`crossChecks` in `config.ts`, plus `FeedsConfigSchema` and the `FeedManager` constructor):

- `LLM_ENABLED` is **derived**: `APP_ENV !== 'prod' && LLM_PROVIDER !== 'off'`. Setting `LLM_ENABLED=true` in prod is rejected at boot; in prod `LLM_PROVIDER` is forced to `off` and `ANTHROPIC_API_KEY` is dropped.
- In dev/beta, `LLM_MODEL` must be in the allow-list of `packages/llm/src/models.ts` (checked when the package is loaded at boot) and `ANTHROPIC_API_KEY` is required when `LLM_PROVIDER=anthropic`.
- In prod, `FEEDS=simulated` is rejected unless `ALLOW_SIMULATED_IN_PROD=true` is set explicitly (for a demo deployment), and even then every quote is badged `simulated`. `FEEDS_FALLBACK` must be `none` in prod.
- `GATE_MODE` is forced to `lr` in prod whatever the variable says.
- `CORS_ORIGIN` is required outside dev and must be a comma-separated list of origins (`scheme://host[:port]`, no `*`, no path, no credentials).
- `FEEDS=replay` requires `REPLAY_FILE`; `REPLAY_FILE`, `HISTORY_DIR` and `PATTERNS_FILE` must resolve inside `DATA_DIR`.
- In prod, `FEEDS=replay` is rejected like `FEEDS=simulated` unless `ALLOW_SIMULATED_IN_PROD=true`: a recorded file re-stamped to the current time is not live data.
- `TRUST_PROXY` entries must be IPv4/IPv6 addresses or CIDRs with a prefix of 1–32 (IPv4) or 1–128 (IPv6); never `true`, never a zero prefix.

## Variables

### General

| name                                              | default                | notes                                                                                                                                  |
| ------------------------------------------------- | ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `APP_ENV`                                         | `dev`                  | `dev` \| `beta` \| `prod`; parsed first because other defaults depend on it                                                            |
| `PORT`                                            | `8787`                 | API (+ dashboard when `WEB_DIST` is set)                                                                                               |
| `HOST`                                            | `0.0.0.0`              |                                                                                                                                        |
| `LOG_LEVEL`                                       | `debug` (dev) / `info` | pino level: `fatal` … `trace`, `silent`                                                                                                |
| `CORS_ORIGIN`                                     | `*` (dev)              | required in beta/prod; comma-separated origins                                                                                         |
| `ACTIVE_CHAIN`                                    | `solana`               | default chain for queries and the dashboard; both chains always run                                                                    |
| `TICK_INTERVAL_MS`                                | `1000`                 | orchestrator cycle (100 … 60 000); also the simulator tick (its state advances in sub-steps of ≤ 1 s at any spacing)                   |
| `HISTORY_MINUTES`                                 | `120`                  | in-memory history window per chain (ring length = minutes × 60 000 / tick, min 60, max 100 000 samples)                                |
| `HISTORY_DIR`                                     | `<DATA_DIR>/history`   | JSONL append of every market snapshot, one file per chain and UTC day; empty string = off (the CDK stacks and Playwright set it empty) |
| `HISTORY_RETENTION_DAYS`                          | `7`                    | days of history kept: older `<chain>-<YYYY-MM-DD>.jsonl` files are deleted at start and at each UTC day rollover; `0` = keep forever   |
| `DATA_DIR`                                        | `data`                 | root that `HISTORY_DIR`, `REPLAY_FILE` and `PATTERNS_FILE` must stay inside; relative to the working directory                         |
| `PATTERNS_FILE`                                   | under `DATA_DIR`       | JSON persistence of mined patterns (default `<DATA_DIR>/patterns.json`); empty string = in-memory only                                 |
| `WEB_DIST`                                        |                        | serve the built dashboard from this directory (unset = API only; the Docker image sets `/app/public`)                                  |
| `TRUST_PROXY`                                     |                        | comma-separated ALB/VPC IPs or CIDRs trusted for `X-Forwarded-For`; never `true`                                                       |
| `WS_MAX_CONNECTIONS`, `WS_MAX_CONNECTIONS_PER_IP` | `100`, `5`             | WebSocket connection caps (global: close 1013; per IP: close 1008)                                                                     |
| `SIM_SEED`                                        | random                 | deterministic simulation and paper engine when set (0 … 2³²−1; mixed with the chain name per chain)                                    |
| `ALLOW_SIMULATED_IN_PROD`                         | `false`                | explicit demo override for `FEEDS=simulated` in prod                                                                                   |
| `LLM_ENABLED`                                     | derived                | read only to reject `true` in prod                                                                                                     |

History recording is on by default outside the CDK stacks: every tick appends one line of about 2.2 kB
per chain, roughly 190 MB per chain and UTC day at the default 1 s tick (about 380 MB a day for both
chains; divide by `TICK_INTERVAL_MS / 1000`). `HISTORY_RETENTION_DAYS` keeps the current day plus that
many days before it, so the default bounds `HISTORY_DIR` at about 3 GB. Only regular files named
`<chain>-<YYYY-MM-DD>.jsonl` directly inside `HISTORY_DIR` are deleted; anything else there (a replay
file under another name, for instance) is left alone. Below a tick of about 350 ms a single day file
exceeds the 512 MiB `REPLAY_FILE` limit.

### Feeds

| name                       | default                                                       | notes                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| -------------------------- | ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `FEEDS`                    | `simulated` (dev) / `live`                                    | `simulated` \| `live` \| `replay`                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `FEEDS_FALLBACK`           | `simulated` (dev, beta) / `none` (prod)                       | `simulated`: once a live venue is `down` (no update for 20 s, 48 s for an Ethereum DEX venue, or sooner when its adapter reports itself down) and has been unhealthy for ≥ 10 s, the seeded simulator's quote for that venue is substituted, badged `source: 'simulated'` with feed message `simulated fallback`; the simulator stops again when every venue recovers. `none` reports it as down (a down venue has no quote). Must be `none` in prod |
| `REPLAY_FILE`              |                                                               | required for `FEEDS=replay`; a JSONL file written by the history recorder, inside `DATA_DIR`, ≤ 512 MiB                                                                                                                                                                                                                                                                                                                                              |
| `REPLAY_SPEED`             | `1`                                                           | replay speed factor (`10` = ten times faster)                                                                                                                                                                                                                                                                                                                                                                                                        |
| `CEX_VENUES`               | `binance,coinbase,kraken`                                     | which CEX adapters to start (one connection per exchange serves both chains)                                                                                                                                                                                                                                                                                                                                                                         |
| `SOLANA_RPC_URL`           | `https://api.mainnet-beta.solana.com`                         | read-only RPC (`getMultipleAccounts`, `getRecentPrioritizationFees`); `http:` in dev, and outside dev only for a private host (a self-hosted node in the VPC)                                                                                                                                                                                                                                                                                        |
| `SOLANA_VENUES`            | `raydium,orca,meteora,jupiter`                                | `raydium`, `orca`, `meteora` share one on-chain adapter; `jupiter` adds the quote poller                                                                                                                                                                                                                                                                                                                                                             |
| `JUPITER_API_KEY`          |                                                               | optional; raises the Jupiter budget from 0.5 to 1 req/s; sent only to `api.jup.ag`                                                                                                                                                                                                                                                                                                                                                                   |
| `JUPITER_POLL_MS`          | `4000`                                                        | minimum cycle of the Jupiter poller. A cycle is 8 requests under the rate budget, so effectively 16 s keyless and 8 s with a key; per-DEX overrides live two cycles                                                                                                                                                                                                                                                                                  |
| `SOLANA_JITO_TIP_LAMPORTS` | `100000`                                                      | Jito tip (lamports, 0 … 1e9) costed on every Solana DEX leg in addition to the base and priority fee; a landed arbitrage bundle pays one, the default is a floor (0.0001 SOL), not a competitive bid. The simulator profile keeps 0                                                                                                                                                                                                                  |
| `ETH_RPC_URL`              | `https://ethereum-rpc.publicnode.com`                         | comma-separated list (≤ 10) = viem `fallback()`; `http:` in dev, and outside dev only for a private host (a self-hosted node in the VPC)                                                                                                                                                                                                                                                                                                             |
| `ETH_VENUES`               | `uniswap-v3-500,uniswap-v3-3000,sushiswap-v2,curve-tricrypto` | all served by one adapter                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `ETH_POLL_MS`              | `12000`                                                       | one block                                                                                                                                                                                                                                                                                                                                                                                                                                            |

Not exposed as variables (fixed in `FeedsConfigSchema`, `packages/feeds/src/registry.ts`): quote `staleAfterMs`
5 000, CEX depth `{ topOfBookUsd: 50 000, slippageBpsPer10k: 3 }`, per-exchange taker-fee overrides,
`usdtBasisBps` 0, Solana `pollMs` 1 000 / `feeRefreshMs` 10 000 / `discoveryRefreshMs` 300 000.

A substituted quote (`FEEDS_FALLBACK=simulated`) is anchored to the live market: while any venue of the chain
still has a live quote, its prices are rescaled by median live mid / median simulated mid, so a mixed
live/simulated snapshot shows the venue's simulated basis but no phantom spread. With no live venue the
simulator's own prices are used.

### Strategy / paper trading

| name                              | default                                 | notes                                                                                                                                                           |
| --------------------------------- | --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `NOTIONAL_USD`                    | `1000`                                  | per opportunity (1 … 1 000 000); every venue quote is priced (impact, CEX slippage) for this size, so `PUT /api/paper/settings` rejects any other `notionalUsd` |
| `MIN_NET_BPS`                     | `5`                                     | opportunity must clear this after all fees before the paper engine considers it                                                                                 |
| `GATE_MODE`                       | `lr-or-rules` (dev, beta) / `lr` (prod) | `lr` \| `lr-or-rules` \| `lr-and-rules`                                                                                                                         |
| `LR_THRESHOLD_BPS`                | `2`                                     | regression prediction must exceed (−1 000 … 1 000)                                                                                                              |
| `AUTO_TRADE`                      | `true`                                  | paper engine takes gated opportunities automatically                                                                                                            |
| `SEED_QUOTE_USD`, `SEED_BASE_USD` | `5000`, `5000`                          | per-venue starting balances (USD-equivalent, resolved at the first observed mid)                                                                                |

Fixed in `packages/core/src/paper/config.ts`: `rebalanceCostBps` 2, latency 600 ms (Solana) / 12 000 ms
(Ethereum), fill-failure base/slope/cap 0.25/0.01/0.55 (Solana) and 0.40/0.015/0.80 (Ethereum), `maxTradeLog`
10 000 (most recent trades kept in memory per chain; metrics cover every trade).

### LLM (dev / beta only)

| name                    | default                                          | notes                                                                                                                                                                                                                      |
| ----------------------- | ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `LLM_PROVIDER`          | `mock` (dev) / `anthropic` (beta) / `off` (prod) | `anthropic` \| `mock` \| `off`; `off` disables the miner without loading the package                                                                                                                                       |
| `LLM_MODEL`             | `claude-opus-5-5`                                | must be in the allow-list (`packages/llm/src/models.ts`); lowercase letters, digits, dots, dashes                                                                                                                          |
| `LLM_EFFORT`            | `high`                                           | `low` \| `medium` \| `high` (`output_config.effort`)                                                                                                                                                                       |
| `LLM_DAILY_BUDGET_USD`  | `5`                                              | hard stop for the cost meter (resets 00:00 UTC); `0` blocks every call. The day's spend is kept in `llm-spend.json` next to `PATTERNS_FILE`, so a restart does not reset it (in-memory only when `PATTERNS_FILE` is empty) |
| `LLM_MIN_SAMPLES`       | `20`                                             | backtest samples required before a rule can activate                                                                                                                                                                       |
| `LLM_MINE_INTERVAL_MIN` | `0`                                              | `0` = manual only; `>0` = periodic mining on both chains (max 7 days)                                                                                                                                                      |
| `ANTHROPIC_API_KEY`     |                                                  | required when `LLM_PROVIDER=anthropic`; never logged (`bootSummary` prints only `anthropicKeyPresent`) or exposed by `GET /api/config`                                                                                     |
