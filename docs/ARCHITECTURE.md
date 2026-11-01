# Architecture

> Paper-trading arbitrage platform for **Solana** and **Ethereum** with a deterministic
> market simulator, pluggable live feeds, a linear-regression signal (prod), and an
> LLM "pattern miner" (dev/beta) that proposes trading rules which are then validated
> by deterministic backtests. **No real money and no private keys are ever used.**

## 1. Goals and non-goals

| Goal | How it is met |
|---|---|
| Real-time SOL and ETH prices from several venues, with arbitrage values and fee breakdowns shown in an "exchange area" | `@arb/feeds` adapters stream venue quotes; `@arb/core` computes gross spread, fees, slippage, net profit; dashboard renders them live over WebSocket |
| Switch between the two blockchains easily | Both chains run concurrently; the active chain is a view selector (`PUT /api/chain`, UI toggle). Switching is instant, nothing restarts |
| A simple LLM system that finds the best trading patterns | `@arb/llm` asks Claude (structured outputs) for candidate rules in a small, schema-validated rule DSL; rules are backtested deterministically and only activated if they beat thresholds |
| Dev/beta environment with model choice, prod with only the linear-regression model | `APP_ENV` gates features: dev/beta expose a model picker and the miner; prod disables the LLM package entirely and runs the ridge-regression gate only |
| Paper figures instead of real money | A paper engine holds virtual balances per venue and simulates latency, fill probability and adverse price movement. Nothing ever signs or broadcasts a transaction |
| Guidance on which AWS product runs the nodes | `docs/AWS_DEPLOYMENT.md` + `infra/cdk` (ECS Fargate for the app, AWS Blockchain Node Runners blueprints for Solana/Ethereum RPC nodes) |

Non-goals: live execution, custody of funds, cross-chain bridging, MEV extraction.

## 2. Repository layout

```
.
├── CLAUDE.md / AGENTS.md          # instructions for coding agents (keep short, link to docs)
├── docs/                          # design, environments, AWS, testing, LLM patterns, ADRs, agent playbooks
├── packages/
│   ├── core/                      # pure domain logic, zero I/O (types, money, fees, arbitrage, paper engine,
│   │                              #   features, ridge regression, rule DSL, simulator, backtest)
│   ├── feeds/                     # venue adapters: CEX WebSocket, Solana (Jupiter), Ethereum (Uniswap quoter),
│   │                              #   simulated and replay feeds, feed manager with health + fallback
│   └── llm/                       # Claude pattern miner: prompts, zod schemas, model registry, cost meter, mock provider
├── apps/
│   ├── api/                       # Fastify REST + WebSocket server, orchestrator loop, env config
│   └── web/                       # React + Vite dashboard
├── infra/
│   ├── cdk/                       # AWS CDK app: VPC, ECS Fargate services per environment, secrets, logs
│   └── docker/                    # Dockerfiles + docker-compose for local runs
└── scripts/                       # backtest CLI, fixture recorder
```

Package names are scoped `@arb/*`. All packages are ESM, TypeScript strict, Node 22.

Dependency direction (never reversed): `core` ← `feeds` ← `api` → `llm` → `core`; `web` depends only on the
shared wire types exported by `core` (`@arb/core/wire`).

## 3. Domain model (packages/core)

### 3.1 Money
Token amounts are **`bigint` in smallest units** (lamports, wei, USDC micro-units). Floats are used only
for display and for statistics, never for balances or fees. `Money` helpers: `parseUnits`, `formatUnits`,
`mulBps`, `toUsd(amount, decimals, priceUsd)`.

### 3.2 Venues and quotes
```ts
type Chain = 'solana' | 'ethereum';
type VenueKind = 'dex' | 'cex';
interface Venue { id: string; chain: Chain; kind: VenueKind; label: string; feeBps: number; }
interface VenueQuote {            // one per venue per cycle, for the configured notional
  venue: string; chain: Chain; pair: 'SOL/USDC' | 'ETH/USDC';
  buyPrice: number;  // effective USD paid per 1 base when BUYING `notional` worth (includes LP/taker fee + impact)
  sellPrice: number; // effective USD received per 1 base when SELLING (includes LP/taker fee + impact)
  mid: number; bid?: number; ask?: number;
  fee: { lpOrTakerBps: number; networkFeeUsd: number; impactBps: number };
  source: 'live' | 'simulated' | 'replay'; ts: number; latencyMs?: number;
}
```
CEX venues: Binance (SOLUSDT/ETHUSDT bookTicker), Coinbase (SOL-USD/ETH-USD ticker), Kraken (SOL/USD, ETH/USD ticker v2).
USDT/USD are treated as USD with a configurable basis (ADR-0003).

Solana DEX venues (pair SOL/USDC, mints `So11111111111111111111111111111111111111112` 9 dp and
`EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v` 6 dp):

| venue id | discovery (slow, cached) | live price (every tick) | notes |
|---|---|---|---|
| `raydium` | `https://api-v3.raydium.io/pools/info/mint?mint1=&mint2=&poolType=standard` and `/pools/key/ids?ids=` (keyless; responses are 1–5 min stale, so used only for pool address, vault addresses, TVL and fee tier) | RPC `getMultipleAccounts` on the AMM v4 base/quote vaults → price = quoteVault / baseVault (decimals-adjusted) | AMM v4 fee 0.25 % |
| `orca` | `https://api.orca.so/v2/solana/pools` (keyless, undocumented limit) for the SOL/USDC Whirlpool address, TVL and `feeRate` | RPC `getAccountInfo` on the Whirlpool account → `sqrtPrice` (u128 at the offset defined by the Whirlpool state layout in `orca-so/whirlpools`) → price = (sqrtPrice / 2^64)² · 10^(decA−decB) | fee from `feeRate` (hundredths of a bp) |
| `meteora` | `https://dlmm.datapi.meteora.ag/pools` (30 req/s limit; `dlmm-api.meteora.ag/pair/all` is legacy) for the DLMM pool address, bin step, base fee | RPC `getAccountInfo` on the `LbPair` account → `activeId` and `binStep` → price = (1 + binStep/10 000)^activeId · 10^(decX−decY) | base fee from `base_factor × bin_step × 10 × 10^power` (1e9 precision) |
| `jupiter` | `GET https://api.jup.ag/swap/v1/program-id-to-label` for DEX labels (`Raydium`, `Raydium CLMM`, `Orca Whirlpool`, `Meteora DLMM`, ...) | `GET /swap/v2/order` (aggregator-best, `priceImpact` in percentage points; `priceImpactPct` is deprecated) and, while it still works, the unmaintained `GET /swap/v1/quote?onlyDirectRoutes=true&dexes=<label>` for per-DEX impact-inclusive quotes; optional `x-api-key`; keyless 0.5 req/s, free key 1 req/s, so polled slowly and staggered | gives `outAmount` incl. LP fee and impact for the exact notional, both directions; overrides the constant-product estimate when fresh |

Account layouts are decoded with fixed offsets verified against the official SDK sources (`raydium-io/raydium-sdk-V2`,
`orca-so/whirlpools`, `MeteoraAg/dlmm-sdk`) and covered by fixture tests with recorded account data. Pool REST
prices are only mids for discovery; effective buy/sell prices are derived with the venue's LP fee and a constant-
product impact estimate from TVL, and Jupiter quotes override the estimate when fresh. `lite-api.jup.ag` and
`quote-api.jup.ag/v6` are deprecated and must not be used. The public RPC (`api.mainnet-beta.solana.com`, also
listed as `api.mainnet.solana.com`) allows 100 requests / 10 s per IP and 40 per method, which fits one batched
`getMultipleAccounts` per tick; prod points `SOLANA_RPC_URL` at its own node.

Ethereum DEX venues (pair ETH/USDC, WETH `0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2` 18 dp,
USDC `0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48` 6 dp), all read-only `eth_call`s batched through Multicall3
(`0xcA11bde05977b3631167028862bE2a173976CA11`) by viem:

| venue id | contract | call |
|---|---|---|
| `uniswap-v3-500` | QuoterV2 `0x61fFE014bA17989E743c5F6cB21bF9697530B21e` | `quoteExactInputSingle({tokenIn, tokenOut, amountIn, fee: 500, sqrtPriceLimitX96: 0})` → `[amountOut, sqrtPriceX96After, initializedTicksCrossed, gasEstimate]` (non-view, revert-based: must be `eth_call`) |
| `uniswap-v3-3000` | same | `fee: 3000` |
| `sushiswap-v2` | Router02 `0xd9e1cE17f2641f24aE83637ab66a2cca9C378B9F` | `getAmountsOut(amountIn, [WETH, USDC])`; thin liquidity, labelled as a demo venue |
| `curve-tricrypto` | TricryptoUSDC `0x7F86Bf177Dd4F3494b841a37e810A34dD56c829B` | `get_dy(2, 0, wei)` / `get_dy(0, 2, usdc)`; coin order asserted at boot via `coins(i)` |

Pool existence is checked once at boot via the V3 factory `0x1F98431c8aD98523631AE4a59f267346ea31F984.getPool`, and
enabled fee tiers are read from `feeAmountTickSpacing(fee)` rather than hard-coded (the v3 SDK now lists 7 tiers; mainnet has
100/500/3000/10000 enabled). Uniswap V4 is deliberately out of scope for v1; when added, the canonical quoter is
`V4Quoter 0x99bd42B2B22e531f283b7F8a86dFf631EB16A9D1` (the msgSender-capable deployment the Uniswap SDK switched to in Oct 2026).

### 3.3 Fees
* **Solana network fee** = `signatures × 5 000 lamports` + `ceil(cuLimit × cuPriceMicroLamports / 1e6)` lamports
  (+ optional Jito tip, default 0). `cuPrice` comes from `getRecentPrioritizationFees` (p75 of the last 150 slots),
  `cuLimit` is per venue (AMM v4 ≈ 60k, CPMM ≈ 140k, CLMM/Whirlpool ≈ 170–250k, Jupiter multi-hop ≈ 300k; config).
  Converted to USD at the current SOL mid.
* **Ethereum network fee** = `gasUnits × (nextBaseFeePerGas + priorityFeePerGas)` wei, converted at the ETH mid.
  `nextBaseFee` is the last element of `eth_feeHistory.baseFeePerGas`, the tip is the median of the 50th-percentile
  rewards over the last 10 blocks floored at 0.01 gwei. Gas units: QuoterV2's `gasEstimate` when available, else
  130 000 for a V3 swap and 110 000 for a V2 swap (official periphery gas snapshots: 105–127k and ~102k).
* **LP fee** per pool tier (Uniswap 0.05 % / 0.30 %, Sushi 0.30 %, Raydium AMM 0.25 %, Orca/Meteora read from the
  pool); **taker fee** per CEX (bps, config, base-tier defaults).
* **Price impact**: live DEX quotes already include it (`outAmount`); the simulator and the REST-mid path apply a
  constant-product model `out = y·Δx(1−f) / (x + Δx(1−f))` with per-venue virtual depth derived from TVL.
  CEX slippage is `0` up to the top-of-book notional, then a configurable bps per extra $10k.

### 3.4 Arbitrage opportunity
For each ordered venue pair `(A, B)` on the same chain and the configured notional `N` (USD):
```
baseBought  = N / A.buyPrice
grossOut    = baseBought × B.sellPrice
grossBps    = (B.sellPrice / A.buyPrice − 1) × 1e4
netUsd      = grossOut − N − A.fee.networkFeeUsd − B.fee.networkFeeUsd
netBps      = netUsd / N × 1e4
breakevenBps= the gross spread at which netUsd == 0 (shown in the UI as the fee hurdle)
```
LP/taker fees and impact are already inside `buyPrice`/`sellPrice`; network fees are added explicitly so the
UI can show the full breakdown. DEX→DEX on one chain is *atomic* (one transaction / one bundle); DEX↔CEX is
*inventory-based* (both legs fire simultaneously from pre-funded balances). Both are modelled; the UI labels which.

### 3.5 Paper engine
* Virtual balances per venue (`base`, `quote` as bigint). Seed balances come from config.
* Execution model (seeded PRNG, fully deterministic for tests):
  1. Opportunity passes the strategy gate (section 5).
  2. Wait `executionLatencyMs` (chain default: Solana ≈ 400–800 ms, Ethereum ≈ 12 s = one block).
  3. Re-price both legs from the feed history at `t + latency` (adverse selection).
  4. Atomic (DEX→DEX): if the re-priced net ≤ 0 the transaction *reverts*: only the network fee is lost.
     Inventory (DEX↔CEX): both legs fill at the re-priced levels, win or lose.
  5. Independent fill-failure probability per chain (competition from other searchers) → revert cost only.
     Defaults are anchored to published measurements: a 2026 Binance/Uniswap simulation study assumes DEX-leg win
     probabilities of only 0.20–0.50 for non-integrated searchers, and an ISSTA 2025 study measured a 58 % failure
     rate for bot transactions on Solana. Contested opportunities (large gross spread) are also where integrated
     searchers win, so the fill probability decreases with spread size.
* Records `PaperTrade { id, chain, buyVenue, sellVenue, notionalUsd, expectedNetUsd, realizedNetUsd,
  status: 'filled' | 'reverted' | 'failed', latencyMs, gate: { lrPredBps, patternIds } }`.
* Metrics: trades, win rate, realised PnL, average net bps, max drawdown, equity curve, per-pair stats.
* Defaults are tuned so the Solana paper win rate lands in the 50–65 % band across seeds (measured 0.51–0.57; see
  `docs/VALIDATION.md`). Because re-priced Solana dislocations still pay most of the time, that band is mostly a
  statement about the fill-failure parameter (base 0.25, +0.01 per bps of net spread, cap 0.55), which is anchored
  to the measured ~58 % failure rate of bot transactions. Ethereum is deliberately worse: with 12 s latency, gas
  and integrated-searcher competition most gated opportunities lose, which matches the published evidence and is
  shown rather than hidden.

### 3.6 Features (shared by regression and rules)
`FeatureVector` is computed per venue pair from the rolling history:
`spread_bps, net_bps, spread_z_20, spread_mean_5, mid_ret_1, mid_ret_5, vol_20, gas_bps, hour_utc,
secs_since_last_opp, quote_age_ms, lr_pred_bps`. Feature names are a closed `enum` so the LLM cannot invent one.

### 3.7 Rule DSL (what the LLM produces)
```ts
type Cond = { feature: FeatureName; op: '<' | '<=' | '>' | '>=' ; value: number };
type Expr = Cond | { all: Expr[] } | { any: Expr[] } | { not: Expr };
interface PatternRule {
  id: string; name: string; hypothesis: string;
  chain: Chain | 'any'; buyVenue?: string; sellVenue?: string;
  when: Expr; minNetBps: number; maxNotionalUsd: number;
  expectedEdgeBps: number; confidence: number;           // 0..1
}
```
Rules are evaluated by `evaluateRule(rule, features)` with no `eval`, no code generation. Depth and size are capped.

### 3.8 Backtest
`backtest(snapshots, gate, { execution })` replays recorded `OpportunitySnapshot`s (features + realised net after
latency) and returns `{ n, hitRate, totalNetUsd, avgNetBps, maxDrawdownUsd, sharpeLike, byPair }`. With `execution`
set (the default for activation decisions) each snapshot is scored **execution-aware**:
`(1 − p_fail) · filledNet + p_fail · (−networkFees)`, with atomic legs whose re-priced net is ≤ 0 clamped to
`−networkFees` (a revert). The raw re-priced score is available for diagnostics only. The same routine scores LLM
rules and the regression model, so numbers are comparable, and a rule cannot be activated on a score that ignores
reverts and failed fills.

## 4. Feeds (packages/feeds)

```ts
interface FeedAdapter {
  readonly id: string; readonly chain: Chain; readonly kind: 'cex' | 'dex' | 'sim' | 'replay';
  start(onQuote: (q: VenueQuote) => void, onStatus: (s: FeedStatus) => void): Promise<void>;
  stop(): Promise<void>;
}
```
* **CEX WebSocket adapters** (built on `ws` so protocol-level ping/pong and `terminate()` are available):
  * Binance: `wss://data-stream.binance.vision/stream?streams=solusdt@bookTicker/ethusdt@bookTicker` (market-data
    host, no key). Payload `{stream, data: {u, s, b, B, a, A}}` with string prices. Server pings every 20 s; reply
    pong (ws does this); 24 h connection limit → proactive reconnect at 23 h; ≤ 5 client messages/s.
    binance.com answers HTTP 451 to US IPs: probe `GET https://data-api.binance.vision/api/v3/ping` at startup and on 451
    switch to `wss://stream.binance.us:9443` (same grammar; pair symbols verified via `api.binance.us/api/v3/exchangeInfo`).
  * Coinbase: `wss://advanced-trade-ws.coinbase.com`, `{"type":"subscribe","product_ids":["SOL-USD","ETH-USD"],"channel":"ticker"}`
    plus a second subscribe to the `heartbeats` channel (dead-connection detection; the official SDK does the same).
    No JWT needed for public channels. Messages `{channel:'ticker', events:[{type, tickers:[{product_id, price, best_bid, best_ask, ...}]}]}`.
    Limits: 8 connections/s and 8 unauthenticated messages/s per IP. Keyless REST fallback:
    `GET /api/v3/brokerage/market/product_book?product_id=SOL-USD` (`/best_bid_ask` is authenticated-only).
  * Kraken: `wss://ws.kraken.com/v2`, `{"method":"subscribe","params":{"channel":"ticker","symbol":["SOL/USD","ETH/USD"],"event_trigger":"bbo"}}`.
    Messages `{channel:'ticker', type:'snapshot'|'update', data:[{symbol, bid, ask, last, ...}]}` (JSON numbers).
    Heartbeat channel ≈ 1/s when idle; client `{"method":"ping"}` keepalive. Subscriptions are not restored after reconnect.
  * All: full-jitter exponential backoff (base 500 ms, cap 30 s, reset after 30 s stable), heartbeat watchdog
    (`terminate()` when silent), resubscribe on reconnect, parse into `VenueQuote` (buy at ask, sell at bid, taker fee).
  * Taker fee defaults (bps, base tier, as of Oct 2026): Binance 10, Coinbase (US) 90, Kraken 80, each stored with an
    `asOf` date and source URL and shown with a "fees as of 2026-10" note in the UI. These make most DEX↔CEX spreads
    unprofitable at the base tier, which is realistic and is shown in the breakeven column.
* **Solana DEX adapters**: pool discovery via the Raydium / Orca / Meteora REST APIs (cached, refreshed every few
  minutes), live prices from on-chain account reads through `@solana/kit` (`getMultipleAccounts` on vaults, Whirlpool
  and LbPair accounts, one batched RPC call per tick), a Jupiter quote poller (both directions, staggered under the
  0.5–1 req/s budget), and `rpc.getRecentPrioritizationFees().send()` for the fee model.
* **Ethereum DEX adapter**: viem `simulateContract`/`readContract` (batched via Multicall3) to Uniswap V3 QuoterV2
  for the 500 and 3000 tiers, Sushiswap V2 `getAmountsOut`, Curve TricryptoUSDC `get_dy`; one poll per 12 s block
  plus `getFeeHistory` for the gas model. RPC transport is viem `fallback([publicnode, drpc, 1rpc])` or `ETH_RPC_URL`.
* **Simulated feed**: seeded market simulator (GBM fair price with regime-switching volatility, per-venue
  mean-reverting basis, random dislocation events that decay over seconds, constant-product impact). This is
  what runs in CI and in this sandbox, where exchange hosts are blocked.
* **Replay feed**: replays `data/history/*.jsonl` at a speed factor.
* **FeedManager**: owns adapters per chain, tracks health (`live | stale | down`), exposes the latest quote per
  venue, and applies the fallback policy: dev/beta may fall back to `simulated` (loudly, with a UI badge);
  prod never silently substitutes data: a down feed is shown as down.

## 5. Strategy gate

Every opportunity with `netBps > minNetBps` is passed through the gate for the current environment:

| Environment | Gate |
|---|---|
| prod | **Ridge regression only**: `lr_pred_bps > lrThresholdBps` |
| dev / beta | Ridge regression **OR** any *active* LLM pattern whose `when` expression matches (configurable to AND) |

### 5.1 Ridge regression (packages/core/regression)
Closed-form ridge `β = (XᵀX + λI)⁻¹Xᵀy` on standardised features, target = realised net bps after latency.
Walk-forward: refit every `refitEvery` samples on the trailing window; never fits on the sample being predicted.
Reports out-of-sample hit rate, MAE and R². Small, dependency-free linear algebra with tests that recover known
coefficients.

### 5.2 LLM pattern miner (packages/llm)
* Input: a compact *market digest* (per venue pair: spread stats, fee hurdle, hour-of-day profile, recent
  opportunity outcomes, current regression coefficients) and the last N paper trades. Raw ticks are never sent.
* Call: `@anthropic-ai/sdk` with **structured outputs** (`output_config.format` from a zod schema), adaptive
  thinking, prompt caching on the stable system prompt, `fallbacks: "default"` for safety-classifier declines,
  explicit handling of `stop_reason === "refusal"` and `max_tokens`.
* Output: up to K `PatternRule`s. Every rule is zod-validated, size/depth-capped, then backtested. A rule is
  **activated** only if `n ≥ minSamples` and `avgNetBps > 0` out-of-sample; otherwise it stays a candidate with
  its score visible in the UI.
* Models: an allow-list with pricing (`claude-opus-5-5` default, `claude-sonnet-5-5`, `claude-haiku-5-5`,
  `claude-fable-5-1`, ...). Dev/beta can pick per request or via `LLM_MODEL`. A cost meter converts usage to
  USD and enforces `LLM_DAILY_BUDGET_USD`.
* `LLM_PROVIDER=mock` returns canned rules for CI/e2e and for running without an API key.
* The LLM never executes anything. It only proposes rules; the engine decides.

## 6. API (apps/api)

Fastify 5, ESM. The orchestrator runs one `ChainRuntime` per chain (feed manager → quotes → opportunities →
gate → paper engine → history) on a timer, and a `Hub` broadcasts to WebSocket clients.

REST (all JSON, `?chain=` defaults to the active chain):
```
GET  /api/health                 feeds, sources, env, llm status
GET  /api/config                 public config (env, chains, notional, thresholds, allowed models)
GET  /api/chain  | PUT /api/chain {chain}
GET  /api/prices                 latest VenueQuote[]
GET  /api/opportunities          ranked opportunities with fee breakdown + gate decision
GET  /api/paper/state            balances, equity, metrics
GET  /api/paper/trades?limit=    trade log
PUT  /api/paper/settings         { notionalUsd, minNetBps, autoTrade }
POST /api/paper/reset
GET  /api/signals                regression status: coefficients, OOS metrics, last prediction
GET  /api/patterns               active + candidate rules with backtest scores
POST /api/patterns/mine          { model? }  (403 in prod)
PUT  /api/patterns/:id           { active: boolean }
GET  /api/models | PUT /api/models/selected   (403 in prod)
```
WebSocket `/ws`: server → client envelopes `{ type, chain, ts, payload }` with
`type ∈ snapshot | quotes | opportunities | trade | paper_state | feed_status | patterns | chain_changed | signals`.
Clients send `{ type: 'hello', chain? }`. All payloads are typed in `@arb/core/wire` and validated with zod.

As implemented (`apps/api`, verified against `@arb/core/wire`):
* Response schemas: `HealthWire`, `PublicConfigWire`, `ChainWire`, `PricesWire`, `OpportunityViewWire[]`
  (opportunity + fee breakdown + `breakevenBps` + `gate`), `PaperStateWire`, `PaperTradesWire`,
  `PaperSettingsWire`, `SignalsWire`, `PatternWire[]`, `MineResponseWire` (`POST /api/patterns/mine`),
  `ModelsWire`. Bodies, queries and params are parsed with the `.strict()` form of the wire schemas.
* Errors are `{ error: { code, message, issues? } }` with no stack: 400 validation, 404 unknown route
  (JSON), 405 with `Allow`, 413 above the 16 KiB body limit, 415 for non-JSON bodies, 500 `internal_error`.
* `POST /api/patterns/mine`: 403 `llm_disabled` in prod before any other work, 429 per-IP token bucket
  (burst 2, one token per 30 s, `Retry-After`) and 429 `budget_exceeded`, 409 while a run is in flight,
  400 `unknown_model`, 502 `provider_error` / `invalid_model_output`. `GET /api/models` is 403 in prod too.
* `PUT /api/patterns/:id {active}`: 409 `not_eligible` unless the backtest bar (`LLM_MIN_SAMPLES`,
  positive average net bps) is met; manual deactivation sticks until re-activated.
* Aggregate `source` in `/api/health` is `live | simulated | mixed | down`; a replayed file (`FEEDS=replay`)
  is reported as `simulated` at the aggregate level while every quote and feed status keeps
  `source: 'replay'`.
* WS: a `hello` (re)targets the connection and is answered with a fresh `snapshot`; a client without a
  chain follows the active chain (`chain_changed` goes to everyone). Close codes: 1003 invalid JSON,
  wrong message or binary frame, 1008 more than 10 messages/s or no hello within 10 s, 1009 frame > 64 KiB,
  1013 connection cap reached, 1001 on shutdown.

## 7. Dashboard (apps/web)

React 19 + Vite + Tailwind. Single page:
1. **Header**: chain segmented control (Solana / Ethereum), environment badge, data-source badge
   (LIVE / SIMULATED / MIXED / DOWN), model picker (dev/beta only).
2. **Exchange area**: venue table (buy, sell, LP/taker fee, network fee, impact, age, source) and ranked
   *opportunity cards* showing gross spread, each fee line, net USD/bps, breakeven, and the gate decision.
3. **Price chart**: mid price per venue over the last N minutes.
4. **Paper trading**: balances, equity curve, metrics, trades table, settings.
5. **Signals**: regression coefficients and OOS metrics.
6. **LLM patterns** (dev/beta): mine button, candidate/active rules with scores, activate toggle, token cost.

## 8. Environments

| | dev | beta | prod |
|---|---|---|---|
| `APP_ENV` | `dev` | `beta` | `prod` |
| Feeds | simulated by default, live optional | live preferred, simulated fallback (badged) | live required, no fallback |
| LLM miner | on, model picker | on, model picker | **off** (package not loaded) |
| Gate | LR or patterns | LR or patterns | LR only |
| Secrets | `.env` | AWS Secrets Manager | AWS Secrets Manager |
| Logging | pretty, debug | JSON, info | JSON, info + CloudWatch alarms |

Config is parsed once with zod (`apps/api/src/config.ts`); invalid prod config fails fast at boot.

## 9. Security and blockchain principles (see docs/BLOCKCHAIN_PRINCIPLES.md)
No private keys anywhere; paper engine has no signer type at all. RPC usage is read-only (`eth_call`,
`getRecentPrioritizationFees`, quote endpoints). bigint for amounts; explicit decimals; slippage and deadline
parameters are modelled even though nothing is sent; idempotent trade ids; rate limiting and backoff on every
external call; circuit breaker on feed failure; audit log of every paper trade; secrets only via env/Secrets
Manager; `.env*` git-ignored; dependency pinning.

## 10. Testing strategy (see docs/TESTING.md)
Unit (core, llm, feeds parsers with recorded fixtures) → integration (api with simulated feeds, WebSocket) →
e2e (Playwright against the dashboard in simulated mode) → infra (`cdk synth`) → validation
(`pnpm backtest` produces `docs/VALIDATION.md`). Each of the user's four acceptance steps maps to named tests.

## 11. Design tradeoffs

Every row is a choice that could reasonably have gone the other way. "Cost" is what we gave up and how it is
mitigated. These are also summarised in the README.

| # | Decision | Alternative(s) | Why we chose it | Cost / mitigation |
|---|---|---|---|---|
| 1 | **One TypeScript monorepo** for engine, feeds, LLM, API, dashboard and infra (ADR-0001) | C++/Rust hot path (as in the 2021 equities engine); Python for the ML parts | One toolchain, one test runner, shared types between server and UI; the project's point is the end-to-end flow and the LLM integration, not microsecond execution | Not an HFT engine. Quote parsing and the opportunity scan are allocation-light but unoptimised; the README notes where a native hot path would go |
| 2 | **Paper-only, no signer anywhere** (ADR-0002) | Testnet execution; a "dry-run" flag on a real signer | Zero chance of losing funds; a reviewer can verify safety by grepping; no key management surface | PnL is a model, not a track record. Realism is recovered by modelling latency, re-pricing, atomic reverts and fill failure, with the assumptions and resulting win-rate band published in `docs/VALIDATION.md` |
| 3 | **Both chains run concurrently; switching selects the view** (ADR-0005) | One active chain with reconfiguration on switch | Instant switch, independent failure domains, trivially testable | Twice the open feeds and memory; per-chain paper ledgers that cannot be netted against each other |
| 4 | **Simulated feed is first-class** (deterministic, seeded) | Live-only with recorded fixtures | Tests and CI are reproducible and need no network (this build environment blocks exchange hosts); the dashboard works in a demo | Sim-to-real gap. Mitigated by badging every quote with its source, by replay of recorded JSONL, and by recorded-message parser tests for every live adapter |
| 5 | **LLM proposes rules in a closed DSL; a deterministic backtest decides** (ADR-0004) | Let the model write strategy code; let an agent place paper trades directly | Hallucination-proof (unknown features fail validation), auditable (a rule is a few lines of JSON with a score), comparable with the regression on the same scorer | Expressiveness is bounded by `FEATURE_NAMES`; genuinely novel signals need a human to add a feature first (playbook provided) |
| 6 | **One structured-output request per mining run over a compact digest** | Streaming raw ticks; multi-turn agent with tools | Predictable cost (daily USD budget), prompt caching on the stable system prompt, no tool-use attack surface | Less context for the model; the digest must be well designed. Raw ticks would cost orders of magnitude more tokens |
| 7 | **Closed-form ridge regression, walk-forward, no ML dependency** for prod | Gradient boosting, small neural net, external ML service | Explainable coefficients, deterministic, tiny, no look-ahead by construction; prod gets a model operators can read | Linear models miss regime non-linearity. In dev/beta the LLM rules cover some of that; prod deliberately does not |
| 8 | **Model DEX↔CEX (inventory) arbitrage next to DEX↔DEX (atomic)** (ADR-0003) | Atomic-only | Real desks run inventory arbitrage; it is where most SOL/ETH spread actually lives | Non-atomic legs carry inventory and rebalancing risk; modelled with a configurable rebalance cost and labelled in the UI. USDT/USDC/USD are treated as USD with a basis parameter |
| 9 | **Keyless REST pool mids + constant-product impact for Solana venues, Jupiter quotes as slow overrides** | Per-venue Jupiter quote on every tick | Jupiter's free budget is 0.5–1 request/s; pool REST endpoints are keyless and fast | Impact is an estimate from TVL between Jupiter refreshes; shown as such in the fee breakdown |
| 10 | **Public keyless RPC defaults with viem `fallback()`; own nodes for prod** | Require provider keys | Zero-config dev experience; prod guidance points to Node Runners in the same AZ | Public endpoints rate-limit and vanish; the feed manager treats them as unreliable and the docs give the paid/self-hosted paths |
| 11 | **In-memory history, patterns and paper state; optional JSONL append** | Postgres/DynamoDB from day one | A single-process paper system does not need a database; fewer moving parts to deploy and review | A restart loses history unless `HISTORY_DIR` is set; **horizontal scaling is not supported**: each API task is an independent replica with its own ledger, so prod runs one task with fast replacement rather than N tasks behind a load balancer |
| 12 | **ECS Fargate + CDK** for the app, **Node Runners** for nodes (ADR-0006) | EKS; Copilot; Terraform; Amazon Managed Blockchain | No cluster to operate, same language as the app, nodes maintained by AWS samples; AMB is retiring and Copilot is end-of-support | Vendor-specific; Terraform users must port one small stack |
| 13 | **Self-hosted nodes recommended for prod, hosted RPC for dev/beta** | Hosted RPC everywhere | Latency to the node is the lever an arbitrage system actually controls; the original project ran local nodes for this reason | $570/month (Ethereum) to $2,000–3,300/month (Solana) plus operations; the cheap path is documented |
| 14 | **`bigint` for every token amount** | `number` or a decimal library | Exact lamports/wei/USDC units, no float drift in balances and fees | No `Math.*`, JSON cannot carry it: wire converters serialise amounts as strings; prices and statistics stay `number` |
| 15 | **Prod cannot load the LLM package or force `LLM_ENABLED`** | A runtime flag | Cost and behaviour in prod are predictable; promotion goes through dev/beta by design | Less flexibility: experimenting in prod requires a deploy of a different environment |
| 16 | **zod at every boundary** (env, HTTP, WS, LLM output, fixtures) | Trust internal types | Runtime guarantees for everything that crosses a process boundary; DoS-resistant caps on rule depth/size | CPU on hot paths; mitigated by validating on ingest, not on every broadcast |
| 17 | **Packages export TypeScript source (`exports` → `src/*.ts`), bundle the API with esbuild** | Per-package `tsc` builds with project references | No build step in dev/tests, no stale `dist` confusion for agents, one artefact for Docker | No incremental builds (irrelevant at this size); the API bundle externalises third-party packages, so the runtime image installs them |
| 18 | **Strict TypeScript, type-aware ESLint, exact dependency pins** | Looser config, caret ranges | Catches whole classes of bugs (floating promises, unsafe `any`, missing `import type`), reproducible installs | Friction for contributors and more frequent manual upgrades |
| 19 | **No network in tests; live adapters tested with recorded fixtures** | Live integration tests in CI | Reproducible, fast, runs in this sandbox | Adapter drift (an exchange changes a field) is caught only by the opt-in live smoke tests, not by CI |
