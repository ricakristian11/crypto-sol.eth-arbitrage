# Environments and configuration

All configuration is read from environment variables, validated once at boot with zod
(`apps/api/src/config.ts`). Invalid or missing values fail fast with a readable message. Copy one of the
`.env.<env>.example` files to `.env` for local runs.

## `APP_ENV` and what it gates

| Setting | `dev` | `beta` | `prod` |
|---|---|---|---|
| Purpose | local development, experiments | shared pre-production on AWS | production paper-trading cluster |
| Default feeds (`FEEDS`) | `simulated` | `live` with `FEEDS_FALLBACK=simulated` | `live`, no fallback |
| LLM miner (`@arb/llm`) | enabled, model picker in UI and `LLM_MODEL` | enabled, model picker | **disabled; package is never imported** |
| Strategy gate | `lr-or-rules` (configurable) | `lr-or-rules` | `lr` only (fixed) |
| `POST /api/patterns/mine`, `PUT /api/models/selected` | allowed | allowed | 403 |
| Secrets | `.env` | AWS Secrets Manager → task env | AWS Secrets Manager → task env |
| Logs | pretty (`pino-pretty`), level `debug` | JSON, `info` | JSON, `info`; CloudWatch alarms on feed-down and error rate |
| CORS | `*` | configured origin | configured origin |

Rules enforced in code:
* `LLM_ENABLED` is **derived**: `APP_ENV !== 'prod' && LLM_PROVIDER !== 'off'`. Setting `LLM_ENABLED=true` in prod is rejected at boot.
* In prod, `FEEDS=simulated` is rejected unless `ALLOW_SIMULATED_IN_PROD=true` is set explicitly (for a demo deployment), and even then every quote is badged `simulated`.
* `GATE_MODE` is forced to `lr` in prod.

## Variables

### General
| name | default | notes |
|---|---|---|
| `APP_ENV` | `dev` | `dev` \| `beta` \| `prod` |
| `PORT` | `8787` | API + dashboard port |
| `HOST` | `0.0.0.0` | |
| `LOG_LEVEL` | `debug` (dev) / `info` | pino level |
| `CORS_ORIGIN` | `*` (dev) | required in beta/prod |
| `ACTIVE_CHAIN` | `solana` | default chain for queries; both chains always run |
| `TICK_INTERVAL_MS` | `1000` | orchestrator cycle |
| `HISTORY_MINUTES` | `120` | in-memory history window per chain |
| `HISTORY_DIR` | `data/history` | optional JSONL append (empty = off) |
| `SIM_SEED` | random | deterministic simulation when set |
| `DATA_DIR` | `data` | root that `HISTORY_DIR`, `REPLAY_FILE` and `PATTERNS_FILE` must stay inside |
| `PATTERNS_FILE` | `data/patterns.json` | JSON persistence of mined patterns (empty = in-memory only) |
| `WEB_DIST` | | serve the built dashboard from this directory (unset = API only) |
| `TRUST_PROXY` | | comma-separated ALB/VPC IPs or CIDRs trusted for `X-Forwarded-For`; never `true` |
| `WS_MAX_CONNECTIONS`, `WS_MAX_CONNECTIONS_PER_IP` | `100`, `5` | WebSocket connection caps |
| `ALLOW_SIMULATED_IN_PROD` | `false` | explicit demo override for `FEEDS=simulated` in prod |

### Feeds
| name | default | notes |
|---|---|---|
| `FEEDS` | `simulated` (dev) / `live` | `simulated` \| `live` \| `replay` |
| `FEEDS_FALLBACK` | `simulated` (dev, beta) / `none` (prod) | `simulated` substitutes a badged simulated quote per venue once that live venue has been `down` for 10 s (at boot or later); `none` reports it as down. Must be `none` in prod |
| `REPLAY_FILE`, `REPLAY_SPEED` | | for `FEEDS=replay` |
| `CEX_VENUES` | `binance,coinbase,kraken` | which CEX adapters to start |
| `SOLANA_RPC_URL` | `https://api.mainnet-beta.solana.com` | read-only RPC (priority fees) |
| `SOLANA_VENUES` | `raydium,orca,meteora,jupiter` | |
| `JUPITER_API_KEY` | | optional; raises Jupiter budget from 0.5 to 1 req/s |
| `JUPITER_POLL_MS` | `4000` | per-venue stagger |
| `ETH_RPC_URL` | `https://ethereum-rpc.publicnode.com` | comma-separated list = viem `fallback()` |
| `ETH_VENUES` | `uniswap-v3-500,uniswap-v3-3000,sushiswap-v2,curve-tricrypto` | |
| `ETH_POLL_MS` | `12000` | one block |

### Strategy / paper trading
| name | default | notes |
|---|---|---|
| `NOTIONAL_USD` | `1000` | per opportunity |
| `MIN_NET_BPS` | `5` | opportunity must clear this after all fees |
| `GATE_MODE` | `lr-or-rules` (dev, beta) / `lr` (prod) | |
| `LR_THRESHOLD_BPS` | `2` | regression prediction must exceed |
| `AUTO_TRADE` | `true` | paper engine takes gated opportunities automatically |
| `SEED_QUOTE_USD`, `SEED_BASE_USD` | `5000`, `5000` | per-venue starting balances |

### LLM (dev / beta only)
| name | default | notes |
|---|---|---|
| `LLM_PROVIDER` | `mock` (dev) / `anthropic` (beta) | `anthropic` \| `mock` \| `off` |
| `LLM_MODEL` | `claude-opus-5-5` | must be in the allow-list |
| `LLM_EFFORT` | `high` | `low` \| `medium` \| `high` |
| `LLM_DAILY_BUDGET_USD` | `5` | hard stop for the cost meter |
| `LLM_MIN_SAMPLES` | `20` | backtest samples required before a rule can activate |
| `LLM_MINE_INTERVAL_MIN` | `0` | `0` = manual only; `>0` = periodic mining |
| `ANTHROPIC_API_KEY` | | required when `LLM_PROVIDER=anthropic` |
