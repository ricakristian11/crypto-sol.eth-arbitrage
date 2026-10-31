# crypto-sol.eth-arbitrage

**Paper-trading arbitrage platform for Solana and Ethereum**, rebuilt from a 2021 college project. It streams
venue prices (live exchange/DEX feeds or a deterministic simulator), computes fee-aware arbitrage
opportunities, gates them with a linear-regression signal (prod) or with rules mined by an LLM (dev/beta),
executes them on paper with realistic latency and fill risk, and shows everything on a live dashboard.

> No real money, no private keys, no transactions are ever sent. See [ADR-0002](docs/adr/0002-paper-only-no-signer.md).

## What it does

| | |
|---|---|
| **Exchange area** | SOL and ETH prices per venue (Binance, Coinbase, Kraken, Raydium, Orca, Meteora, Jupiter, Uniswap V3, Sushiswap, Curve) updated in real time; ranked arbitrage opportunities with gross spread, LP/taker fee, network fee, price impact, net profit and breakeven |
| **Chain switch** | Solana ⇄ Ethereum with one click; both chains run concurrently, switching is instant |
| **LLM pattern miner** (dev/beta) | Claude proposes trading rules in a closed, schema-validated DSL from a market digest; rules are backtested deterministically and only activated when they pay out-of-sample. Pick the model per run |
| **Linear regression** (prod) | Walk-forward ridge regression over spread/volatility/gas features predicts realised net bps after latency; prod runs this gate only |
| **Paper engine** | Virtual balances per venue, simulated execution delay, re-pricing, atomic reverts vs inventory fills, fill-failure probability; win rate, PnL, drawdown, equity curve |
| **AWS** | Nodes via AWS Blockchain Node Runners (Solana RPC on `i7i`/`i8g`, Ethereum `r7g` + gp3), app on ECS Fargate via CDK; dev/beta and prod stages |

## Quick start (no keys needed)
```bash
pnpm install
pnpm dev                 # API on :8787 with simulated feeds + mock LLM, dashboard on :5173
pnpm test                # unit + integration tests (no network)
pnpm test:e2e            # Playwright against the dashboard
pnpm backtest -- --chain solana --seed 42 --minutes 120
```
Live feeds: copy `.env.beta.example` to `.env`, set `FEEDS=live` (exchange and RPC hosts must be reachable).
Claude: set `LLM_PROVIDER=anthropic` and `ANTHROPIC_API_KEY` (dev/beta only).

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
packages/core   pure domain logic (money, fees, arbitrage, paper engine, features, ridge regression, rule DSL, simulator, backtest, wire types)
packages/feeds  venue adapters (CEX WebSocket, Solana REST/Jupiter, Ethereum viem), simulated + replay feeds, feed manager
packages/llm    Claude pattern miner (structured outputs), model allow-list, cost meter, mock provider
apps/api        Fastify REST + WebSocket, orchestrator (one runtime per chain)
apps/web        React + Vite dashboard
infra/cdk       AWS CDK: ECS Fargate services per environment
infra/docker    Dockerfile (single image) + docker-compose
scripts         backtest / validation report, fixture recorder
```

## Environments
`APP_ENV=dev|beta|prod`. Dev and beta can pick any model in the allow-list (`claude-opus-5-5` default,
`claude-sonnet-5-5`, `claude-haiku-5-5`, `claude-fable-5-1`, ...) and run the miner; prod never loads the LLM
package and runs the ridge-regression gate only. See [docs/ENVIRONMENTS.md](docs/ENVIRONMENTS.md).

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
monorepo, replaces live execution with an honest paper engine, and adds the LLM pattern miner.
