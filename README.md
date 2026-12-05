# crypto-sol.eth-arbitrage

[![CI](https://github.com/ricakristian11/crypto-sol.eth-arbitrage/actions/workflows/ci.yml/badge.svg)](https://github.com/ricakristian11/crypto-sol.eth-arbitrage/actions/workflows/ci.yml)

**Paper-trading arbitrage platform for Solana and Ethereum**, rebuilt from a 2021 college project. It streams
venue prices (live exchange/DEX feeds or a deterministic simulator), computes fee-aware arbitrage
opportunities, gates them with a linear-regression signal (prod) or with rules mined by an LLM (dev/beta),
executes them on paper with realistic latency and fill risk, and shows everything on a live dashboard.

> No real money, no private keys, no transactions are ever sent. See [ADR-0002](docs/adr/0002-paper-only-no-signer.md).

## What it does

|                                  |                                                                                                                                                                                                                                                                   |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Exchange area**                | SOL and ETH prices per venue (Binance, Coinbase, Kraken, Raydium, Orca, Meteora, Jupiter, Uniswap V3, Sushiswap, Curve) updated in real time; ranked arbitrage opportunities with gross spread, LP/taker fee, network fee, price impact, net profit and breakeven |
| **Chain switch**                 | Solana ⇄ Ethereum with one click; both chains run concurrently, switching is instant                                                                                                                                                                              |
| **LLM pattern miner** (dev/beta) | Claude proposes trading rules in a closed, schema-validated DSL from a market digest; rules are backtested deterministically and only activated when they pay out-of-sample. Pick the model per run                                                               |
| **Linear regression** (prod)     | Walk-forward ridge regression over spread/volatility/gas features predicts realised net bps after latency; prod runs this gate only                                                                                                                               |
| **Paper engine**                 | Virtual balances per venue, simulated execution delay, re-pricing, atomic reverts vs inventory fills, fill-failure probability; win rate, PnL, drawdown, equity curve                                                                                             |
| **AWS**                          | Nodes via AWS Blockchain Node Runners (Solana RPC on `i7i`/`i8g`, Ethereum `r7g` + gp3), app on ECS Fargate via CDK; dev/beta and prod stages                                                                                                                     |

## Quick start (no keys needed)

```bash
pnpm install             # Node 22, pnpm 10
pnpm dev                 # API on :8787 (APP_ENV=dev: simulated feeds + mock LLM), dashboard on :5173
pnpm test                # unit + integration tests, every package (no network)
pnpm test:e2e            # Playwright against the dashboard (starts the API and Vite itself)
pnpm backtest -- --chain solana --seed 42 --minutes 120
pnpm typecheck && pnpm lint && pnpm format:check
```

Live feeds: copy `.env.example` to `.env` at the repository root and set `FEEDS=live` (the API reads `.env` in its
working directory, then the one at the workspace root; variables already set in the shell win, and the boot log
line names the files it read. Exchange, DEX and RPC hosts must be reachable;
in dev a venue that stays down is replaced by a badged simulated quote). Claude: set `LLM_PROVIDER=anthropic`
and `ANTHROPIC_API_KEY` (dev/beta only; `.env.dev.example` is that profile). Every variable: [docs/ENVIRONMENTS.md](docs/ENVIRONMENTS.md).

## How to demo it

```bash
pnpm install
pnpm dev                 # API :8787 (simulated feeds, mock miner, SIM_SEED unset = random), dashboard :5173
open http://localhost:5173
```

What you will see on the dashboard:

- **Badges** in the header: `DEV`, data source `SIMULATED` (hover for per-venue health) and a `SIMULATED market data`
  notice under it, plus `WS open` once the socket is up. With live feeds the badge turns `LIVE`, `MIXED` or `DOWN`.
- **Exchange area**: one row per venue (Binance, Coinbase, Kraken, Raydium, Orca, Meteora, Jupiter on Solana)
  updating every second with buy/sell price, LP or taker fee, network fee, impact, age and source, and ranked
  opportunity cards showing gross spread, every fee line, net USD/bps, breakeven and the gate decision
  (`lr: pred … bps`, matched patterns). The first paper trade can take ten minutes or more (the regression needs
  20 realised samples before it predicts, then a dislocation that clears the gate); auto-trade and min net bps are editable in the Paper panel, while the
  notional is fixed to `NOTIONAL_USD` because every venue quote is priced for that size.
- **Switch**: click `Ethereum` in the header: the venue set becomes Binance, Coinbase, Kraken, Uniswap V3
  0.05 % / 0.30 %, SushiSwap V2, Curve, the price chart and paper ledger follow, nothing restarts
  (`PUT /api/chain`; both chains keep running).
- **Mine**: in the Patterns panel pick a model and press `Mine patterns`: the mock provider returns 2–3
  schema-valid rules in a few hundred ms (zero cost); each card shows the hypothesis, the rule, its backtest score
  and why it is still a candidate (`awaiting 20 backtest samples`) or active. With `LLM_PROVIDER=anthropic` the
  same button calls Claude and the run summary shows tokens, cost and trials evaluated.

## Architecture in one picture

```
 feeds (live | simulated | replay)        core (pure)                         api / web
 ┌──────────────┐  VenueQuote   ┌──────────────────────────────┐   REST + WS   ┌──────────────┐
 │ Binance WS   │──────────────▶│ findOpportunities (fees, impact)│────────────▶│ exchange area │
 │ Coinbase WS  │               │ features → RidgeSignal (prod)  │              │ chain switch  │
 │ Kraken WS    │               │ rules DSL ← LLM miner (dev/beta)│             │ paper ledger  │
 │ Jupiter/REST │               │ PaperEngine (latency, reverts) │              │ patterns      │
 │ viem eth_call│               │ backtest (same scorer for both)│              │ signals       │
 └──────────────┘               └──────────────────────────────┘              └──────────────┘
```

Details: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) · environments: [docs/ENVIRONMENTS.md](docs/ENVIRONMENTS.md) ·
LLM: [docs/LLM_PATTERNS.md](docs/LLM_PATTERNS.md) · AWS: [docs/AWS_DEPLOYMENT.md](docs/AWS_DEPLOYMENT.md) ·
principles: [docs/BLOCKCHAIN_PRINCIPLES.md](docs/BLOCKCHAIN_PRINCIPLES.md) · validation: [docs/VALIDATION.md](docs/VALIDATION.md) ·
testing: [docs/TESTING.md](docs/TESTING.md) · decisions: [docs/adr](docs/adr) · for coding agents: [AGENTS.md](AGENTS.md), [docs/agents](docs/agents).

## Repository layout

```
packages/core   pure domain logic (money, fees, arbitrage, paper engine, features, ridge regression, rule DSL, simulator, backtest, wire schemas)
packages/feeds  venue adapters (CEX WebSocket, Solana on-chain + Jupiter, Ethereum viem), simulated + replay feeds, FeedManager
packages/llm    Claude pattern miner (structured outputs), model allow-list, cost meter, mock provider
apps/api        Fastify REST + WebSocket, orchestrator (one runtime per chain), env config
apps/web        React + Vite dashboard
e2e             Playwright specs (playwright.config.ts at the root)
infra/cdk       AWS CDK: ECS Fargate service per environment (dev, beta, prod)
infra/docker    Dockerfile (single image) + docker-compose
scripts         backtest / validation report (docs/VALIDATION.md), fixture recorder
docs            architecture, environments, security, testing, validation, AWS, LLM patterns, ADRs, agent playbooks
```

Each package has its own README with commands, endpoints or module maps.

## Environments

`APP_ENV=dev|beta|prod`. Dev and beta can pick any model in the allow-list (`claude-opus-5-5` default,
`claude-sonnet-5-5`, `claude-haiku-5-5`, `claude-fable-5-2`, and the previous generation `claude-fable-5-1`,
`claude-opus-5`, `claude-sonnet-5`) and run the miner; prod never loads the LLM package and runs the
ridge-regression gate only. See
[docs/ENVIRONMENTS.md](docs/ENVIRONMENTS.md).

## Key tradeoffs (full table in [docs/ARCHITECTURE.md §11](docs/ARCHITECTURE.md#11-design-tradeoffs))

1. **TypeScript everywhere, not a C++/Rust hot path**: one toolchain and shared types beat raw latency for a
   paper-trading portfolio piece; the README says where a native path would go.
2. **Paper-only with no signer**: zero fund risk and a safety story you can grep for, at the price of PnL being
   a model. Realism comes from modelled latency, reverts and fill failure, with the win-rate band published.
3. **LLM proposes rules in a closed DSL, a deterministic backtest decides**: hallucination-proof and auditable,
   but the pattern space is bounded by the feature list.
4. **Closed-form ridge regression in prod**: explainable and deterministic, blind to non-linear regimes.
5. **Both chains always run; switching is a view**: instant and isolated, twice the resources.
6. **Deterministic simulator as a first-class feed**: reproducible tests without network access, with a
   sim-to-real gap that is badged everywhere and narrowed by replay and recorded fixtures.
7. **In-memory state, one API task in prod**: simple to run and review, no horizontal scaling.
8. **Self-hosted nodes for prod (Node Runners), hosted RPC for dev/beta**: latency control versus
   $570–3,300/month; AMB is retiring so this is the AWS path that remains.
9. **`bigint` amounts and zod at every boundary**: exactness and runtime safety versus ergonomics and CPU.

## Relation to the original project

The 2021 version paired a C++ equities engine (microsecond-level execution, linear-regression signals) with
on-chain arbitrage scripts for Solana and Ethereum running against self-hosted nodes on a VPS. This rebuild
keeps the ideas (fee-aware cross-venue spreads, regression signal, local nodes for latency) in one TypeScript
monorepo, replaces live execution with an honest paper engine, and adds the LLM pattern miner. If a native hot
path were ever needed it would replace exactly two pieces: the exchange frame parsers
(`packages/feeds/src/cex/*.ts`) and the per-tick opportunity scan (`packages/core/src/arbitrage.ts`); the
contracts around them (`VenueQuote`, `Opportunity`) would not change.

## Verification and licence

What was tested, how, and what it found (live venues, Docker image, CI, browser suite) is in
[docs/TEST_REPORT.md](docs/TEST_REPORT.md). Released under the [MIT licence](LICENSE).
