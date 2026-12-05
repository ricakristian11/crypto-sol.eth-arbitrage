# Testing

How the four acceptance steps of the project brief are proven, level by level, and how to run each
level. Everything below runs without network access: live venues, RPC nodes and the Anthropic API are
never contacted by a test unless you opt in explicitly (§6). Paper trading only: no test, fixture or
helper holds a key or signs anything.

## 1. Test pyramid

| Level           | Where                                     | Runner / command                                                       | Files |   Tests | What it proves                                                                                                                                                                                                                                                                                                                                                                                     |
| --------------- | ----------------------------------------- | ---------------------------------------------------------------------- | ----: | ------: | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Unit            | `packages/core/src/**/*.test.ts`          | `pnpm --filter @arb/core test`                                         |    24 |     176 | Money (`bigint`), fee models, arbitrage math and breakeven, paper engine (seeded PRNG, reverts, fill failure), features, ridge regression (recovers known coefficients, walk-forward), rule DSL (schema, normalise, evaluate), simulator, backtest, wire schemas                                                                                                                                   |
| Unit            | `packages/feeds/src/**/*.test.ts`         | `pnpm --filter @arb/feeds test`                                        |    23 |     142 | CEX parsers against recorded-shape fixtures, Solana account-layout decoding and discovery, Ethereum quoter via a fake EIP-1193 node, retry/backoff, rate limiter, reconnecting WebSocket (loopback `ws` server), simulated and replay feeds, FeedManager health + fallback                                                                                                                         |
| Unit            | `packages/llm/src/**/*.test.ts`           | `pnpm --filter @arb/llm test`                                          |    10 |      76 | Prompt digest, zod output schema and size caps, model allow-list and pricing, cost meter and daily budget, mock provider, Anthropic provider with a mocked SDK (structured output, refusal, `max_tokens`, safety fallback)                                                                                                                                                                         |
| Unit (UI)       | `apps/web/src/**/*.test.ts(x)`            | `pnpm --filter @arb/web test` (vitest + jsdom)                         |    12 |     135 | Every panel renders from wire fixtures (`src/__fixtures__/wire.ts`, parsed through the wire schemas), store reducers, typed API client, reconnecting socket client, formatting, rule pretty-printer                                                                                                                                                                                                |
| Integration     | `apps/api/src/**/*.test.ts`               | `pnpm --filter @arb/api test`                                          |    17 |     118 | Fastify routes end to end on simulated feeds (fixed seed, fake clock): health/config/chain, prices change between ticks, opportunities carry fees + breakeven + gate, paper state/settings/reset, mining with the mock provider, rate limit, prod 403s; WebSocket hub envelopes, close codes and caps; orchestrator (prod never loads `@arb/llm`); `main.ts` boots exactly as Playwright starts it |
| Infra / scripts | `infra/cdk/test`, `scripts/src/*.test.ts` | `pnpm --filter @arb/infra-cdk test`, `pnpm --filter @arb/scripts test` | 1 + 2 | 39 + 22 | `cdk synth` of every environment with assertions on the template; backtest CLI produces the validation report and the Solana win-rate band holds; fixture recorder dry run                                                                                                                                                                                                                         |
| End to end      | `e2e/*.spec.ts`                           | `pnpm test:e2e` (Playwright, Chromium)                                 |     6 |      17 | The real dashboard against the real API in simulated mode: the four acceptance steps as a user sees them, plus phone layout and dark mode                                                                                                                                                                                                                                                          |
| Validation      | `scripts` → `docs/VALIDATION.md`          | `pnpm backtest -- --write-docs`                                        |     – |       – | Multi-seed paper-engine run with the published assumptions and the measured win-rate band (acceptance step 4)                                                                                                                                                                                                                                                                                      |

Counts are what `pnpm test` reports at the root: **87 test files, 708 tests** (plus the two opt-in live
files, 7 tests, skipped by default). Re-count with `pnpm test` after adding tests; the table is a
snapshot, not a contract.

## 2. Acceptance steps → tests

| Step (project brief)                                                                                                    | Unit / integration proof                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | End-to-end proof (`e2e/`)                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ----------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. SOL and ETH prices from several venues update in real time; arbitrage values and fees are shown in the exchange area | `packages/core`: `arbitrage.test.ts`, `fees.test.ts`, `quotes.test.ts`; `packages/feeds`: `cex/*.test.ts`, `dex/**/*.test.ts`, `sim/simulatedAdapter.test.ts`, `manager.test.ts`; `apps/api/src/routes/routes.test.ts` → "GET /api/prices returns badged quotes that change between ticks", "GET /api/opportunities carries the fee breakdown, breakeven and gate decision"; `apps/api/src/ws/hub.test.ts` → "hello → snapshot; a tick → quotes and opportunities…"; `apps/web`: `components/ExchangeArea.test.tsx`                                                                                                         | `exchange-area.spec.ts` → "shows a price row for every venue of the active chain" (≥ 5 `venue-row-*`, every row badged `simulated`), "prices update in real time over the WebSocket" (a buy price changes within 15 s), "opportunity cards show every fee line, net and breakeven" (`fee-*` ×7, `net-usd`, `net-bps`, `breakeven`, `gate-decision`), "badges the data source as SIMULATED in the dev environment" (`data-source-badge`, `simulated-notice`, `env-badge`)            |
| 2. Switch between the two blockchains                                                                                   | `apps/api/src/routes/routes.test.ts` → "GET/PUT /api/chain switch the view…"; `apps/api/src/runtime/orchestrator.test.ts` → "runs both chains deterministically for a seed and switches the active chain as a view"; `apps/api/src/ws/hub.test.ts` → "clients without a chain follow the active chain"; `apps/web`: `components/Header.test.tsx`, `state/store.test.ts`                                                                                                                                                                                                                                                     | `chain-switch.spec.ts` → "switches the venue set to Ethereum, keeps streaming, and switches back" (Ethereum venue rows incl. `uniswap-v3-500`, `sushiswap-v2`; `GET /api/chain` = `ethereum`; a price still changes; Solana venues restored); `layout.spec.ts` → "has no horizontal scroll and the chain switch is usable" (390 × 844)                                                                                                                                              |
| 3. A simple LLM system finds the best trading patterns (model choice in dev/beta, off in prod)                          | `packages/llm`: `miner.test.ts`, `schema.test.ts`, `providers/anthropic.test.ts`, `providers/mock.test.ts`, `models.test.ts`, `cost.test.ts`; `packages/core`: `rules/*.test.ts`, `backtest.test.ts`, `digest.test.ts`; `apps/api/src/routes/routes.test.ts` → "lists, mines with the mock provider, and activates/deactivates", "rate limits mining per address and rejects unknown models", "GET/PUT /api/models", "403 for mining and models, LLM not loaded…"; `apps/api/src/runtime/orchestrator.test.ts` → "never loads @arb/llm in prod…"; `apps/web`: `components/PatternsPanel.test.tsx`, `lib/rulePretty.test.ts` | `patterns.spec.ts` → "model picker is visible with the default model selected" (`claude-opus-5-5`, `GET /api/models`), "mining produces scored pattern cards with readable rules" (`mine-button` → ≥ 1 `pattern-card` with a pretty-printed `pattern-rule`, `pattern-score` with backtest n / hit rate / avg net, `mine-run` shows "trials evaluated"), "selecting another model updates the server-side selection" (`PUT /api/models/selected` observed through `GET /api/models`) |
| 4. Validation with paper figures, a medium success rate, AWS guidance                                                   | `packages/core/src/paper/engine.test.ts` (deterministic per seed, reverts, fill failure); `scripts/src/validation.test.ts` (report sections, Solana win-rate band, JSON schema); `infra/cdk/test/synth.test.ts`; `apps/api/src/routes/routes.test.ts` → "state, trades, settings and reset", "eventually settles paper trades on the simulated Solana feed"; `apps/web`: `components/PaperPanel.test.tsx`                                                                                                                                                                                                                   | `paper.spec.ts` → "shows equity and PnL tiles and per-venue balances", "settings form updates minNetBps through the API" (`PUT /api/paper/settings`, verified via `GET /api/paper/state` and after a reload), "two-step reset clears the ledger; the trades table shows its empty state" (`reset-button` → `reset-confirm-yes`; `trades-empty`), "the equity tile is consistent with /api/paper/state"; the success-rate evidence itself is `docs/VALIDATION.md` (§7)               |

Cross-cutting, not tied to one step: `layout.spec.ts` → "renders the dark colour scheme", "renders the
light colour scheme" (`prefers-color-scheme` tokens in `apps/web/src/styles.css`).

## 3. Running each level

```bash
pnpm test                         # every vitest project at once (packages, apps, infra, scripts); ≈ 25 s
pnpm --filter @arb/core test      # one package; same for @arb/feeds, @arb/llm, @arb/api, @arb/web, @arb/scripts
pnpm test:watch                   # vitest in watch mode
pnpm test:coverage                # v8 coverage for packages/* and apps/*
pnpm test:e2e                     # Playwright: starts the API (:8787) and Vite (:5173), runs e2e/*.spec.ts; ≈ 30 s
pnpm exec playwright test e2e/paper.spec.ts --headed   # one spec, with a window
pnpm exec playwright show-report  # HTML report of the last run; traces are kept on failure
pnpm typecheck && pnpm lint && pnpm exec prettier --check .   # the rest of the gate
```

The full gate before declaring work done is `pnpm typecheck && pnpm lint && pnpm test`, plus
`pnpm test:e2e` when the UI or the API contract changed (`docs/agents/testing-checklist.md`).

### 3.1 How the e2e run is wired

`playwright.config.ts` starts two servers and waits for their URLs:

- API: `APP_ENV=dev FEEDS=simulated LLM_PROVIDER=mock SIM_SEED=7 HISTORY_DIR= PATTERNS_FILE=` →
  deterministic simulated quotes for both chains, the mock miner (canned, schema-valid rules, zero
  cost), no JSONL history and no pattern persistence, so every start is a clean slate.
- Web: Vite dev server proxying `/api` and `/ws` to the API, so `page.request` against the baseURL
  reaches the API too.

Outside CI (`reuseExistingServer`) an already-running `pnpm dev` is reused; in CI both are started
fresh and `retries: 1` is on. Specs run in **one worker, serially**: the API's active chain, paper
settings and selected model are process-global, so every spec opens the Solana view through
`e2e/helpers.ts#openDashboard` and restores what it changed in `afterEach`. No spec waits for a paper
trade (the first gated trade can take ten simulated minutes or more); the paper spec turns auto-trade off, resets,
and asserts the empty state instead.

Chromium is the Playwright-pinned revision found through `PLAYWRIGHT_BROWSERS_PATH`
(`/opt/pw-browsers` in this sandbox, revision 1243 for Playwright 1.63). Do not run
`playwright install` here; if the browser is not found, export `PLAYWRIGHT_BROWSERS_PATH` to the
directory that holds `chromium-<revision>`.

## 4. Fixtures: where they come from

- **CEX frames** (`packages/feeds/src/cex/__fixtures__/*.json`): hand-written messages in the documented
  shape of each exchange (field names and types as in `docs/ARCHITECTURE.md` §4: Binance `bookTicker`,
  Coinbase Advanced Trade `ticker`, Kraken v2 `ticker`), with synthetic prices. The parser tests
  assert the numeric `VenueQuote` output, so a field rename upstream fails the test.
- **Solana accounts** are produced by `packages/feeds/src/dex/solana/encoders.ts`, which writes bytes
  at the offsets verified against the official SDK layouts (Raydium AMM v4 vaults, Orca Whirlpool
  `sqrtPrice`, Meteora `LbPair` `activeId`/`binStep`); REST discovery responses are mirrored in
  `discoveryFixtures.ts`.
- **Ethereum quotes** come from a fake EIP-1193 node in the tests that ABI-decodes each `eth_call`
  (including Multicall3 `aggregate3` batches) and encodes the reply, so viem runs for real.
- **LLM output** (`packages/llm/src/__fixtures__/anthropic.ts`, `digest.ts`): a fake
  `@anthropic-ai/sdk` client (`fakeClient`, `reply`) that answers in the documented Messages shape
  with a structured-output JSON block, a refusal `stop_reason` or a `max_tokens` truncation on request,
  plus a fixed market digest (`fixtureDigest`); no recorded API traffic, no key.
- **Dashboard wire fixtures** (`apps/web/src/__fixtures__/wire.ts`) are parsed through the
  `@arb/core/wire` zod schemas at import time, so they cannot drift from the API contract.
- **Everything time-based** uses an injected clock (`packages/feeds/src/testing/fakeClock.ts`) and a
  seeded PRNG (`packages/core/src/rng.ts`); the simulator is a pure function of `(seed, tick)`.

The opt-in recorder `pnpm --filter @arb/scripts record-fixtures -- --target <venue>` captures raw
payloads from a real venue when you have network access (only its dry run is tested).

## 5. Why there is no network in tests

1. Reproducibility: exchange prices never repeat, so assertions on live data cannot be exact; the
   seeded simulator and recorded-shape fixtures give the same bytes on every run.
2. The sandbox and CI block exchange, DEX, RPC and Anthropic hosts; a test that needed them would be
   red for reasons unrelated to the code.
3. Cost and secrets: a mining call costs money and needs `ANTHROPIC_API_KEY`; CI must not hold the key.
4. AGENTS.md invariant 6: every external call is covered by a test that does not touch the network.

The cost of this choice (ADR table, `docs/ARCHITECTURE.md` §11 row 19) is adapter drift: an exchange
renaming a field is caught only by the live smoke tests below, not by CI.

## 6. Opt-in live smoke tests

Both are skipped unless the variable is set, and are never part of `pnpm test` in CI.

```bash
# Real exchange / DEX / RPC endpoints, ≈ 25 s in total. Optional SOLANA_RPC_URL, ETH_RPC_URL, JUPITER_API_KEY.
LIVE_FEEDS=1 pnpm --filter @arb/feeds exec vitest run live        # packages/feeds/src/live.test.ts

# One real Claude call through the production code path (structured outputs, cost meter).
LIVE_LLM=1 ANTHROPIC_API_KEY=... pnpm --filter @arb/llm exec vitest run live   # packages/llm/src/live.test.ts
```

Run them when an adapter or the SDK is upgraded, and after an exchange announces an API change.
They are read-only (public market data, `eth_call`) and spend at most one mining request.

The feeds suite covers Binance, Coinbase and Kraken (WebSocket), the Solana on-chain pools (Raydium,
Orca, Meteora), Jupiter (aggregator plus the three per-DEX labels) and the four Ethereum DEX venues.
Its first run against the real endpoints (2026-12-05) found two defects that fixtures written from
documentation could not: Meteora's pool list has a different shape and is paginated, and Jupiter
labels the Whirlpool program `Whirlpool`. Both are fixed and pinned by tests, one of them on a
recorded response (`packages/feeds/src/dex/solana/__fixtures__/meteora-pools.recorded.json`).

Behind an HTTPS proxy (a cloud sandbox, a corporate network) Node needs to be told to use it, and the
`ws` client needs one more nudge; `scripts/dev/ws-env-proxy.mjs` does that without touching the product:

```bash
NODE_OPTIONS="--use-env-proxy --import $PWD/scripts/dev/ws-env-proxy.mjs" \
  LIVE_FEEDS=1 pnpm --filter @arb/feeds exec vitest run live
# the same prefix runs the whole API on live data: ... APP_ENV=dev FEEDS=live pnpm --filter @arb/api run start:dev
```

## 6.1 Container smoke test and CI

`scripts/docker-smoke.sh [image]` boots the image the way `infra/docker/docker-compose.yml` does
(simulated feeds, mock miner, no keys) on a read-only root filesystem and checks that the container
becomes healthy, serves `/api/health`, `/api/prices` and the dashboard, and does not run as root. It
exits non-zero for an image that dies at boot (which is how the `pino-pretty` boot crash was found).

`.github/workflows/ci.yml` runs three jobs on every push and pull request: the gate (`typecheck`,
`lint`, `format:check`, `test`, `build`) and the Playwright suite in a clean `node:22-bookworm`
container, and `docker build` followed by the smoke script.

## 7. Validation report

`docs/VALIDATION.md` is generated by `pnpm backtest -- --write-docs` (`scripts/src/backtest.ts`):
6 seeds × 2 chains × 120 simulated minutes through the paper engine with the regression gate, with
every assumption (latency, fill-failure parameters, simulator profile) printed in the report.
`scripts/src/validation.test.ts` re-runs a shorter version and asserts the Solana win-rate band
(50–65 %), which is the evidence for the "medium success rate" acceptance step.
