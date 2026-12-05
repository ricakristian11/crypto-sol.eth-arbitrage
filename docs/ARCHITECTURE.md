# Architecture

> Paper-trading arbitrage platform for **Solana** and **Ethereum** with a deterministic
> market simulator, pluggable live feeds, a linear-regression signal (prod), and an
> LLM "pattern miner" (dev/beta) that proposes trading rules which are then validated
> by deterministic backtests. **No real money and no private keys are ever used.**

## 1. Goals and non-goals

| Goal                                                                                                                   | How it is met                                                                                                                                                                            |
| ---------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Real-time SOL and ETH prices from several venues, with arbitrage values and fee breakdowns shown in an "exchange area" | `@arb/feeds` adapters stream venue quotes; `@arb/core` computes gross spread, fees, slippage, net profit; dashboard renders them live over WebSocket                                     |
| Switch between the two blockchains easily                                                                              | Both chains run concurrently; the active chain is a view selector (`PUT /api/chain`, UI toggle). Switching is instant, nothing restarts                                                  |
| A simple LLM system that finds the best trading patterns                                                               | `@arb/llm` asks Claude (structured outputs) for candidate rules in a small, schema-validated rule DSL; rules are backtested deterministically and only activated if they beat thresholds |
| Dev/beta environment with model choice, prod with only the linear-regression model                                     | `APP_ENV` gates features: dev/beta expose a model picker and the miner; prod disables the LLM package entirely and runs the ridge-regression gate only                                   |
| Paper figures instead of real money                                                                                    | A paper engine holds virtual balances per venue and simulates latency, fill probability and adverse price movement. Nothing ever signs or broadcasts a transaction                       |
| Guidance on which AWS product runs the nodes                                                                           | `docs/AWS_DEPLOYMENT.md` + `infra/cdk` (ECS Fargate for the app, AWS Blockchain Node Runners blueprints for Solana/Ethereum RPC nodes)                                                   |

Non-goals: live execution, custody of funds, cross-chain bridging, MEV extraction.

## 2. Repository layout

```
.
├── CLAUDE.md / AGENTS.md          # instructions for coding agents (keep short, link to docs)
├── docs/                          # design, environments, security, testing, validation, AWS, LLM patterns,
│                                  #   ADRs (docs/adr), agent playbooks (docs/agents)
├── packages/
│   ├── core/                      # pure domain logic, zero I/O (types, money, fees, arbitrage, paper engine,
│   │                              #   features, ridge regression, rule DSL, simulator, backtest, wire schemas)
│   ├── feeds/                     # venue adapters: CEX WebSocket, Solana on-chain + Jupiter, Ethereum (viem),
│   │                              #   simulated and replay feeds, feed manager with health + fallback
│   └── llm/                       # Claude pattern miner: prompt, zod schemas, model registry, cost meter,
│                                  #   providers/anthropic.ts and providers/mock.ts
├── apps/
│   ├── api/                       # Fastify REST + WebSocket server, orchestrator loop, env config
│   └── web/                       # React + Vite dashboard
├── e2e/                           # Playwright specs (playwright.config.ts at the root starts API + Vite)
├── infra/
│   ├── cdk/                       # AWS CDK app: VPC, ECS Fargate service per environment, secrets, logs, alarms
│   └── docker/                    # Dockerfile (one image) + docker-compose for local runs
├── scripts/                       # backtest / validation CLI, fixture recorder
└── data/                          # DATA_DIR when the API runs from the root: JSONL history, replay files,
                                   #   patterns.json (git-ignored). The default is relative to the API's working
                                   #   directory: apps/api/data under `pnpm dev`, /app/data in the image
```

Package names are scoped `@arb/*`. All packages are ESM, TypeScript strict, Node 22.

Dependency direction (never reversed): `core` ← `feeds` ← `api` → `llm` → `core`; `web` imports
`@arb/core/wire` at runtime (zod schemas, converters) and `@arb/core` for types only. Packages export
TypeScript source (`exports` → `src/*.ts`); only the API (esbuild) and the dashboard (Vite) have a build.

## 3. Domain model (packages/core)

### 3.1 Money

Token amounts are **`bigint` in smallest units** (lamports, wei, USDC micro-units). Floats are used only
for display and for statistics, never for balances or fees. `Money` helpers: `parseUnits`, `formatUnits`,
`mulBps`, `toUsd(amount, decimals, priceUsd)`.

### 3.2 Venues and quotes

```ts
type Chain = 'solana' | 'ethereum';
type VenueKind = 'dex' | 'cex';
interface Venue {
  // registry in packages/core/src/venues.ts (VENUES, venuesForChain)
  id: VenueId;
  chain: Chain;
  kind: VenueKind;
  label: string;
  feeBps: number; // LP fee (DEX) or base-tier taker fee (CEX)
  quoteAsset: 'USDC' | 'USDT' | 'USD';
  txUnits: number;
  feeNote: string;
}
interface VenueQuote {
  // one per venue per cycle, for the configured notional
  venue: string;
  chain: Chain;
  pair: 'SOL/USDC' | 'ETH/USDC';
  buyPrice: number; // effective USD paid per 1 base when BUYING `notional` worth (includes LP/taker fee + impact)
  sellPrice: number; // effective USD received per 1 base when SELLING (includes LP/taker fee + impact)
  mid: number;
  bid?: number;
  ask?: number;
  fee: { lpOrTakerBps: number; networkFeeUsd: number; impactBps: number };
  source: 'live' | 'simulated' | 'replay';
  ts: number;
  latencyMs?: number;
}
```

Venue ids are plain (`binance`, `raydium`, `uniswap-v3-500`, ...); a CEX id is shared by both chains (same
exchange, different pair), so venue identity is `{ id, chain }`. CEX venues: Binance (SOLUSDT/ETHUSDT
bookTicker), Coinbase (SOL-USD/ETH-USD ticker), Kraken (SOL/USD, ETH/USD ticker v2). USDT is treated as USD
with a configurable basis (`cex.usdtBasisBps` in `FeedsConfigSchema`, default 0; ADR-0003).

Solana DEX venues (pair SOL/USDC, mints `So11111111111111111111111111111111111111112` 9 dp and
`EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v` 6 dp):

| venue id  | discovery (slow, cached)                                                                                                                                                                                                                                                                                                     | live price (every tick)                                                                                                                                                                                                                                                                                                                                                                                                                                                              | notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `raydium` | `https://api-v3.raydium.io/pools/info/mint?mint1=&mint2=&poolType=standard` and `/pools/key/ids?ids=` (keyless; responses are 1–5 min stale, so used only for pool address, vault addresses, TVL and fee tier)                                                                                                               | the AMM v4 base/quote vault accounts (SPL token amount u64 at offset 64) → price = quoteVault / baseVault (decimals-adjusted)                                                                                                                                                                                                                                                                                                                                                        | AMM v4 fee 0.25 %                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `orca`    | `https://api.orca.so/v2/solana/pools` (keyless, undocumented limit) for the SOL/USDC Whirlpool address, TVL and `feeRate`                                                                                                                                                                                                    | the Whirlpool account → `sqrtPrice` (u128 at offset 65, `feeRate` u16 at 45, per `orca-so/whirlpools`) → price = (sqrtPrice / 2^64)² · 10^(decA−decB)                                                                                                                                                                                                                                                                                                                                | fee from `feeRate` (hundredths of a bp)                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `meteora` | `https://dlmm.datapi.meteora.ag/pools?filter_by=token_x=<SOL> && token_y=<USDC> && is_blacklisted=false&sort_by=tvl:desc&page_size=20` (the list is paginated; 30 req/s limit; `dlmm-api.meteora.ag/pair/all` is legacy) for the DLMM pool address, bin step (`pool_config.bin_step`), base fee (`pool_config.base_fee_pct`) | the `LbPair` account → `activeId` and `binStep` → price = (1 + binStep/10 000)^activeId · 10^(decX−decY)                                                                                                                                                                                                                                                                                                                                                                             | base fee from `base_factor × bin_step × 10 × 10^power` (1e9 precision)                                                                                                                                                                                                                                                                                                                                                                                                |
| `jupiter` | `GET https://api.jup.ag/swap/v1/program-id-to-label` at boot: the `dexes=` label of each venue is looked up by its program id (`Raydium`, `Whirlpool`, `Meteora DLMM` as served on 2026-12-05; a failed request keeps those built-in labels)                                                                                 | `GET /swap/v2/order` (aggregator-best, `priceImpact` in percentage points; `priceImpactPct` is deprecated) and `GET /swap/v1/quote?onlyDirectRoutes=true&dexes=<label>` for per-DEX impact-inclusive quotes, both with `slippageBps=50`; optional `x-api-key` (sent only to `api.jup.ag`); keyless 0.5 req/s, free key 1 req/s, so one cycle of 8 requests (2 aggregator + 2 per DEX) takes 16 s keyless or 8 s with a key; `JUPITER_POLL_MS` (4 s) is only the minimum cycle length | gives `outAmount` incl. LP fee and impact for the exact notional, both directions; overrides the constant-product estimate for the three on-chain venues while younger than two request cycles (32 s keyless, 16 s with a key), so an override never expires before its refresh; the override amounts are rescaled from the pool mid at capture to the live pool mid (the route's fee + impact ratio is kept), so the venue's effective prices always follow the pool |

The three on-chain venues are served by one adapter (`solana-onchain`, `packages/feeds/src/dex/solana/onchain.ts`)
that reads all the accounts above with **one** `getMultipleAccounts` per tick (`solana.pollMs`, 1 s) and
`getRecentPrioritizationFees` every 10 s; the `jupiter` adapter (`jupiter.ts`) shares pool mids, the fee state
and the per-venue overrides with it through `SolanaDexShared` (`shared.ts`). Account layouts are decoded with
fixed offsets verified against the official SDK sources (`raydium-io/raydium-sdk-V2`, `orca-so/whirlpools`,
`MeteoraAg/dlmm-sdk`) and covered by tests on synthetic account bytes written at those offsets
(`dex/solana/encoders.ts`). Pool REST prices are only mids for discovery (cached 5 min). Discovery never
delays a price read once a pool is known: the three venues are looked up independently, an expired entry is
served at once and refreshed in the background, a failed load is not repeated before a backoff (30 s, doubling
to the cache TTL), a decode error re-downloads the pool at most once a minute, and only the first tick after
start waits for discovery (≤ 2 s). Effective buy/sell
prices are derived with the venue's LP fee and a constant-product impact estimate from TVL, and Jupiter quotes
override the estimate when fresh. `lite-api.jup.ag` and `quote-api.jup.ag/v6` are deprecated and must not be
used. The public RPC (`api.mainnet-beta.solana.com`, also listed as `api.mainnet.solana.com`) allows 100
requests / 10 s per IP and 40 per method, which fits one batched `getMultipleAccounts` per tick (the adapter
limits itself to 5 req/s); prod points `SOLANA_RPC_URL` at its own node. Every RPC attempt is bounded at 5 s on
the injected clock (the `@solana/kit` transport has no timeout of its own): a stalled response is aborted and
retried instead of holding the tick.

Ethereum DEX venues (pair ETH/USDC, WETH `0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2` 18 dp,
USDC `0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48` 6 dp), all read-only `eth_call`s batched through Multicall3
(`0xcA11bde05977b3631167028862bE2a173976CA11`) by viem:

| venue id          | contract                                                   | call                                                                                                                                                                                                         |
| ----------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `uniswap-v3-500`  | QuoterV2 `0x61fFE014bA17989E743c5F6cB21bF9697530B21e`      | `quoteExactInputSingle({tokenIn, tokenOut, amountIn, fee: 500, sqrtPriceLimitX96: 0})` → `[amountOut, sqrtPriceX96After, initializedTicksCrossed, gasEstimate]` (non-view, revert-based: must be `eth_call`) |
| `uniswap-v3-3000` | same                                                       | `fee: 3000`                                                                                                                                                                                                  |
| `sushiswap-v2`    | Router02 `0xd9e1cE17f2641f24aE83637ab66a2cca9C378B9F`      | `getAmountsOut(amountIn, [WETH, USDC])`; thin liquidity, labelled as a demo venue                                                                                                                            |
| `curve-tricrypto` | TricryptoUSDC `0x7F86Bf177Dd4F3494b841a37e810A34dD56c829B` | `get_dy(2, 0, wei)` / `get_dy(0, 2, usdc)`; coin order asserted at boot via `coins(i)`                                                                                                                       |

All four venues are served by one adapter (`ethereum-dex`, `packages/feeds/src/dex/ethereum/adapter.ts`) that polls
once per block (`ETH_POLL_MS`, 12 s). Pool existence is checked once at boot via the V3 factory
`0x1F98431c8aD98523631AE4a59f267346ea31F984.getPool`, and enabled fee tiers are read from `feeAmountTickSpacing(fee)`
rather than hard-coded (the v3 SDK now lists 7 tiers; mainnet has 100/500/3000/10000 enabled); boot failures are
retried with backoff (`boot.ts`). Uniswap V4 is deliberately out of scope for v1; when added, the canonical quoter is
`V4Quoter 0x99bd42B2B22e531f283b7F8a86dFf631EB16A9D1` (the msgSender-capable deployment the Uniswap SDK switched to in Oct 2026).

### 3.3 Fees

- **Solana network fee** = `signatures × 5 000 lamports` + `ceil(cuLimit × cuPriceMicroLamports / 1e6)` lamports
  - Jito tip (`SOLANA_JITO_TIP_LAMPORTS`, default 100 000 lamports on live feeds; 0 in the simulator profile).
    `cuPrice` comes from `getRecentPrioritizationFees` (p75 of the last ≤ 150 slots),
    `cuLimit` is per venue (`SOLANA_CU_LIMITS` in `packages/core/src/venues.ts`: Raydium AMM v4 60k, Orca Whirlpool
    180k, Meteora DLMM 180k, Jupiter multi-hop 300k). Converted to USD at the current SOL mid.
- **Ethereum network fee** = `gasUnits × (nextBaseFeePerGas + priorityFeePerGas)` wei, converted at the ETH mid.
  `nextBaseFee` is the last element of `eth_feeHistory.baseFeePerGas`, the tip is the median of the 50th-percentile
  rewards over the last 10 blocks floored at 0.01 gwei. Gas units: `max(ETHEREUM_GAS_UNITS[venue], gasEstimate +
51 000)` when QuoterV2 returns a `gasEstimate` (it covers `pool.swap` only; the 51 000 = 21 000 intrinsic +
  30 000 router/allowance/`transferFrom` overhead, `ETHEREUM_TX_OVERHEAD_GAS`), else `ETHEREUM_GAS_UNITS` (130 000
  for a V3 swap, 110 000 for Sushi V2, 180 000 for Curve; official periphery gas snapshots: 105–127k and ~102k).
- **LP fee** per pool tier (`DEX_LP_FEE_BPS`: Uniswap 0.05 % / 0.30 %, Sushi 0.30 %, Curve 0.04 % default, Raydium
  AMM 0.25 %, Orca 0.30 %, Meteora 0.20 %; Orca/Meteora are read from the pool when live); **taker fee** per CEX
  (`CEX_TAKER_FEE_BPS` base-tier defaults, overridable per deployment through `FeedsConfig.cex.takerFeeBps`).
- **Price impact**: live DEX quotes already include it (`outAmount`); the simulator and the REST-mid path apply a
  constant-product model `out = y·Δx(1−f) / (x + Δx(1−f))` with per-venue virtual depth derived from TVL.
  CEX slippage is `0` up to the top-of-book notional ($50k default), then a configurable bps per extra $10k
  (3 bps default; `FeedsConfig.cex.depth`).

### 3.4 Arbitrage opportunity

For each ordered venue pair `(A, B)` on the same chain and the configured notional `N` (USD):

```
baseBought  = N / A.buyPrice
grossOut    = baseBought × B.sellPrice
grossBps    = (B.sellPrice / A.buyPrice − 1) × 1e4
netUsd      = grossOut − N − A.fee.networkFeeUsd − B.fee.networkFeeUsd − rebalanceUsd
netBps      = netUsd / N × 1e4
breakevenBps= the mid-to-mid spread at which netUsd == 0 (shown in the UI as the fee hurdle)
```

LP/taker fees and impact are already inside `buyPrice`/`sellPrice`; network fees and the rebalance charge are
added explicitly so the UI can show the full breakdown (`fees: { buyLpOrTakerUsd, sellLpOrTakerUsd,
buyNetworkFeeUsd, sellNetworkFeeUsd, impactUsd, rebalanceUsd, totalUsd }`). DEX→DEX on one chain is _atomic_
(one transaction / one bundle, `rebalanceUsd = 0`); any CEX leg makes it _inventory-based_ (both legs fire
simultaneously from pre-funded balances, charged `rebalanceCostBps`, default 2). Both are modelled; the UI
labels which. Quotes older than `DEFAULT_MAX_QUOTE_AGE_MS` (5 s Solana, 30 s Ethereum) are ignored. A fresh
quote that cannot be priced (a non-finite or non-positive price, a non-finite fee) is left out of the scan and
reported through `onInvalidQuote`, so it costs its own pairs only; `evaluatePair` throws `MoneyError` on such
input, and `VenueQuoteWireSchema` (API payloads, replay files) requires positive prices.

### 3.5 Paper engine

- Virtual balances per venue (`base`, `quote` as bigint). Seed balances come from config.
- Execution model (seeded PRNG, fully deterministic for tests):
  1. Opportunity passes the strategy gate (section 5).
  2. Wait `latencyMs` (`DEFAULT_PAPER_CHAIN_CONFIG` in `packages/core/src/paper/config.ts`: Solana 600 ms,
     Ethereum 12 000 ms = one block).
  3. Re-price both legs from the feed history at `t + latency` (adverse selection). A leg whose quote at that
     time is older than `DEFAULT_MAX_QUOTE_AGE_MS` (a stalled feed keeps its last quote in the snapshot) counts
     as having no quote: the execution is booked `failed` (network fees only) and the regression skips the
     sample, so a stall is never settled or trained at the frozen price.
  4. Atomic (DEX→DEX): if the re-priced net ≤ 0 the transaction _reverts_: only the network fee is lost.
     Inventory (DEX↔CEX): both legs fill at the re-priced levels, win or lose; a leg the sell venue cannot
     fund fails (fees only). A filled inventory trade is rebalanced in the same settlement, which is what
     `rebalanceCostBps` pays for: the base bought on the buy venue moves to the sell venue and the notional
     moves back, so the net effect on the ledgers is `sell.quote += realizedNet` and every venue keeps its
     seeded split (a one-directional flow cannot drain a venue into `rejected:balance`). Transfer time is not
     modelled: the rebalance is instantaneous, funds are never in transit.
  5. Independent fill-failure probability per chain (competition from other searchers) → revert cost only:
     `min(cap, base + slope × expectedNetBps)` (Solana 0.25 + 0.01/bps, cap 0.55; Ethereum 0.40 + 0.015/bps,
     cap 0.80). Defaults are anchored to published measurements: a 2026 Binance/Uniswap simulation study
     assumes DEX-leg win probabilities of only 0.20–0.50 for non-integrated searchers, and an ISSTA 2025 study
     measured a 58 % failure rate for bot transactions on Solana. Contested opportunities (large gross spread)
     are also where integrated searchers win, so the fill probability decreases with spread size.
- Records `PaperTrade { id, chain, buyVenue, sellVenue, pairKey, executionClass, notionalUsd, baseAmount,
expectedNetUsd, realizedNetUsd, status: 'filled' | 'reverted' | 'failed', latencyMs,
gate: { lrPredBps, patternIds }, ts, settledTs }`; ids are `<chain>-000001…`, deterministic per seed.
- Metrics: trades, wins/losses, win rate, realised PnL, average net bps, max drawdown, equity curve
  (mark-to-market and realised PnL), per-pair stats. They are running aggregates over every trade since the last
  reset; the trade log itself keeps the most recent `maxTradeLog` trades (default 10 000), so memory and the cost
  of a `paper_state` broadcast do not grow with uptime.
- Defaults are tuned so the Solana paper win rate lands in the 50–65 % band across seeds (measured 0.51–0.57; see
  `docs/VALIDATION.md`). Because re-priced Solana dislocations still pay most of the time, that band is mostly a
  statement about the fill-failure parameter (base 0.25, +0.01 per bps of net spread, cap 0.55), which is anchored
  to the measured ~58 % failure rate of bot transactions. Ethereum is deliberately worse: with 12 s latency, gas
  and integrated-searcher competition most gated opportunities lose, which matches the published evidence and is
  shown rather than hidden.

### 3.6 Features (shared by regression and rules)

`FeatureVector` is computed per venue pair from the rolling history:
`spread_bps, net_bps, spread_z_20, spread_mean_5, mid_ret_1, mid_ret_5, vol_20, gas_bps, hour_utc,
secs_since_last_opp, quote_age_ms, lr_pred_bps`. Feature names are a closed `enum` so the LLM cannot invent one.
Rules may reference any of them; the regression takes all but `lr_pred_bps` (its own output) and `hour_utc`
(a rule feature only: it wraps at 00:00 UTC, which a linear model fitted on a window of minutes cannot use).
`spread_z_20` is 0 when the 20-sample spread is constant.

### 3.7 Rule DSL (what the LLM produces)

```ts
type Cond = { feature: FeatureName; op: '<' | '<=' | '>' | '>='; value: number };
type Expr = Cond | { all: Expr[] } | { any: Expr[] } | { not: Expr };
interface PatternRule {
  id: string;
  name: string;
  hypothesis: string;
  chain: Chain | 'any';
  buyVenue?: string;
  sellVenue?: string;
  when: Expr;
  minNetBps: number;
  maxNotionalUsd: number;
  expectedEdgeBps: number;
  confidence: number; // 0..1
}
```

Rules are evaluated by `evaluateRule(rule, features, context)` with no `eval`, no code generation
(`packages/core/src/rules/evaluate.ts`). `RULE_LIMITS` (`rules/schema.ts`): depth ≤ 3, ≤ 8 conditions, ≤ 8
entries per `all`/`any`, name ≤ 80 and hypothesis ≤ 400 characters. The model returns rules without `id`;
`normalizeRule` assigns a content-hash id and de-duplicates.

### 3.8 Backtest

`backtest(snapshots, gate, { notionalUsd, execution? })` (`packages/core/src/backtest.ts`) replays recorded
`OpportunitySnapshot`s (features + realised net after latency) and returns
`{ n, hitRate, totalNetUsd, avgNetBps, maxDrawdownUsd, sharpeLike, byPair }`. With `execution`
set (what the API uses for activation decisions) each snapshot is scored **execution-aware**:
`(1 − p_fail) · filledNet + p_fail · (−networkFees)`, with atomic legs whose re-priced net is ≤ 0 clamped to
`−networkFees` (a revert). The raw re-priced score is available for diagnostics only. The same routine scores LLM
rules and the regression model, so numbers are comparable, and a rule cannot be activated on a score that ignores
reverts and failed fills.

## 4. Feeds (packages/feeds)

```ts
interface FeedSink {
  onQuote(q: VenueQuote): void;
  onStatus(s: FeedStatus): void;
  onNetworkFee(f: NetworkFeeState): void;
}
interface FeedAdapter {
  // packages/feeds/src/types.ts
  readonly id: string;
  readonly chain: Chain;
  readonly kind: 'cex' | 'dex' | 'sim' | 'replay';
  readonly venues: readonly string[]; // venue ids this adapter produces (health is tracked per venue)
  start(sink: FeedSink): Promise<void>;
  stop(): Promise<void>;
}
```

The registry (`packages/feeds/src/registry.ts`) turns a zod-validated `FeedsConfig` (built by the API from env;
this package never reads `process.env`) into adapters per chain and mode. Adapter ids: `binance`, `coinbase`,
`kraken`, `solana-onchain`, `jupiter`, `ethereum-dex`, `simulated`, `replay`.

- **CEX WebSocket adapters** (built on `ws` so protocol-level ping/pong and `terminate()` are available). One
  connection per exchange serves **both chains**: `createSharedCexFeeds` opens it once and each chain's
  `FeedManager` gets a view (`CexFeed.adapterFor(chain)`); the connection starts with the first view and stops
  with the last.
  - Binance: `wss://data-stream.binance.vision/stream?streams=solusdt@bookTicker/ethusdt@bookTicker` (market-data
    host, no key). Payload `{stream, data: {u, s, b, B, a, A}}` with string prices. Server pings every 20 s; reply
    pong (ws does this); 24 h connection limit → proactive reconnect at 23 h; ≤ 5 client messages/s.
    binance.com answers HTTP 451 to US IPs: probe `GET https://data-api.binance.vision/api/v3/ping` at startup and on 451
    switch to `wss://stream.binance.us:9443` (same grammar; `SOLUSD`/`ETHUSD` symbols are mapped too).
  - Coinbase: `wss://advanced-trade-ws.coinbase.com`, `{"type":"subscribe","product_ids":["SOL-USD","ETH-USD"],"channel":"ticker"}`
    plus a second subscribe to the `heartbeats` channel (dead-connection detection; the official SDK does the same).
    No JWT needed for public channels. Messages `{channel:'ticker', events:[{type, tickers:[{product_id, price, best_bid, best_ask, ...}]}]}`.
    Limits: 8 connections/s and 8 unauthenticated messages/s per IP. No REST fallback is implemented.
  - Kraken: `wss://ws.kraken.com/v2`, `{"method":"subscribe","params":{"channel":"ticker","symbol":["SOL/USD","ETH/USD"],"event_trigger":"bbo"}}`.
    Messages `{channel:'ticker', type:'snapshot'|'update', data:[{symbol, bid, ask, last, ...}]}` (JSON numbers).
    Heartbeat channel ≈ 1/s when idle; client `{"method":"ping"}` keepalive every 30 s. Subscriptions are not restored
    after reconnect, so the resubscribe hook sends them again.
  - All (`util/reconnectingWebSocket.ts`): full-jitter exponential backoff (base 500 ms, cap 30 s, reset after 30 s
    stable), 10 s handshake timeout, 30 s heartbeat watchdog (`terminate()` when silent), 1 MiB `maxPayload`,
    resubscribe on reconnect, host allow-list, parse into `VenueQuote` with core `quoteFromCexTick` (buy at ask,
    sell at bid, taker fee, top-of-book depth model). A refused subscription (Kraken `success: false`, Coinbase
    `type: "error"`) is never read as an acknowledgement: the affected chains report `down` with
    `subscription rejected: <exchange text>` and the connection is dropped so the backoff and the resubscribe
    hook retry it, unless the refusal names one symbol while the other chain still streams on that connection.
  - Taker fee defaults (`CEX_TAKER_FEE_BPS`, bps, base tier, as of Oct 2026): Binance 10, Coinbase (US) 90,
    Kraken 80, shown with a "fees as of 2026-10" note in the dashboard footer. These make most DEX↔CEX spreads
    unprofitable at the base tier, which is realistic and is shown in the breakeven column.
- **Solana DEX adapters** (§3.2): `solana-onchain` does pool discovery via the Raydium / Orca / Meteora REST APIs
  (cached 5 min), live prices from on-chain account reads through `@solana/kit` (one batched `getMultipleAccounts`
  per 1 s tick on the vaults, Whirlpool and LbPair accounts) and `rpc.getRecentPrioritizationFees().send()` every
  10 s for the fee model; `jupiter` polls both directions per venue, staggered under the 0.5–1 req/s budget (one
  cycle of 8 requests: 16 s keyless, 8 s with a key; not the 4 s of `JUPITER_POLL_MS`, which is only a floor), and
  publishes impact-inclusive overrides through `SolanaDexShared` that the on-chain adapter uses for two cycles.
- **Ethereum DEX adapter** (`ethereum-dex`): viem `simulateContract`/`readContract` (batched via Multicall3) to Uniswap
  V3 QuoterV2 for the 500 and 3000 tiers, Sushiswap V2 `getAmountsOut`, Curve TricryptoUSDC `get_dy`; one poll per
  12 s block plus `getFeeHistory(10 blocks, p50)` for the gas model. Venues fail independently: a venue whose
  call reverts is skipped for that poll and named in the adapter's status message while the others still quote;
  the adapter reports `down` only when no venue answers. RPC transport is viem `http()` for one URL or
  `fallback()` over the comma-separated `ETH_RPC_URL` list (default `https://ethereum-rpc.publicnode.com`; the CDK
  stacks add `eth.drpc.org`); `http:` URLs are allowed in dev only.
- **Simulated feed** (`simulated`): seeded core `MarketSimulator` on the injected clock (GBM fair price with
  regime-switching volatility, per-venue mean-reverting basis, random dislocation events that decay over seconds,
  constant-product impact); same seed + same clock ⇒ identical quotes, every quote `source: 'simulated'`. The
  hidden state advances in sub-steps of at most 1 s, so any tick spacing (`TICK_INTERVAL_MS` up to 60 s, or a
  gap after a suspended process) follows the same process as 1 s ticks. This is what runs in CI and in this
  sandbox, where exchange hosts are blocked.
- **Replay feed** (`replay`): replays one JSONL file written by `HistoryRecorder` (`REPLAY_FILE`, inside `DATA_DIR`,
  ≤ 512 MiB) at `REPLAY_SPEED`, re-stamping each snapshot to the current time while every quote keeps the age it
  had in the recording (`snapshot.ts − quote.ts`, not divided by the speed), so a leg that was stale live is
  stale in the replay; every quote `source: 'replay'`. A failed load (missing file, I/O error) is retried by the
  manager's restart backoff and reported by file name and error code only.
- **FeedManager** (`manager.ts`): owns the adapters of one chain, restarts a failed adapter with backoff
  (1 s … 30 s; a stop while a start is still pending waits for it and then stops the adapter, so no socket
  outlives the manager), tracks per-venue health from update age (`live` ≤ 5 s, `stale` ≤ 20 s, else `down`, or
  `down` as soon as the adapter reports itself down and the quote is older than 5 s; an adapter may declare its
  own cadence per venue through `healthThresholds(venue)`: the Ethereum DEX adapter and the simulated Ethereum DEX
  venues use two and four polls, i.e. `stale` > 24 s and `down` > 48 s at the 12 s block cadence, and the Jupiter
  poller uses two and four of its request cycles, 16 s keyless or 8 s with a key; the arbitrage scan still ignores
  any quote older than its own limit, 5 s on Solana), exposes the
  latest quote and fee state per venue (a `down` venue has **no** effective quote: its last price is withdrawn
  from the snapshot so nothing can be priced against a frozen leg; the status keeps `lastTs`), and applies the
  fallback policy: with `FEEDS_FALLBACK=simulated` (dev/beta) a venue that is `down` and has been unhealthy for
  ≥ 10 s is substituted by the simulated adapter's quote for that venue (reported as `health: 'live', source:
'simulated', message: 'simulated fallback'`). While at least one venue of the chain still has a live quote the
  substitute is anchored to it: every price is rescaled by median live mid / median of the simulator's venue mids,
  so the venue keeps its simulated basis but sits at the live price level and a mixed snapshot shows no phantom
  spread (with no live venue the simulator's own prices are used). A substitute is fresh on the simulator's own
  cadence (24 s for a simulated Ethereum DEX venue) and each of its updates emits a `quotes` event. The simulator
  is stopped again once no venue needs it, so a later outage waits the full grace period; prod never substitutes data (the constructor rejects any fallback) and a
  down feed is shown as down. Aggregate `dataSource` per chain is `live | simulated | mixed | down | replay` over
  the venues that are currently live.

## 5. Strategy gate

Each tick, features and a gate decision (`gate()` in `packages/core/src/strategy.ts`) are computed for every
opportunity with `netBps > −10` and at least the top 12; the paper engine only _considers_ those with
`netBps > minNetBps` (`MIN_NET_BPS`, default 5) whose decision passes. `GATE_MODE`:

| Mode           | Gate                                                                                                                       | Where              |
| -------------- | -------------------------------------------------------------------------------------------------------------------------- | ------------------ |
| `lr`           | **Ridge regression only**: `lr_pred_bps > LR_THRESHOLD_BPS` (default 2); no model yet = fail                               | forced in prod     |
| `lr-or-rules`  | regression **OR** any _active_ LLM pattern whose `when` expression (and chain/venue/minNetBps/maxNotional filters) matches | dev / beta default |
| `lr-and-rules` | regression **AND** a matching active pattern                                                                               | dev / beta, opt-in |

The decision (`pass, mode, lrPredBps, matchedRuleIds, reasons`) is shown on every opportunity card and stored on
the trade (`gate: { lrPredBps, patternIds }`).

### 5.1 Ridge regression (packages/core/src/regression)

Closed-form ridge `β = (XᵀX + λI)⁻¹Xᵀy` on standardised features (`REGRESSION_FEATURES` = all features except
`lr_pred_bps` and `hour_utc`, see section 3.6), target = realised net bps after latency. Walk-forward
(`RidgeSignal`): every sample is scored out-of-sample before it is stored, then the model refits every
`refitEvery` samples on the trailing window (defaults: λ 1, refit every 10, window 500, 20 samples before the
first fit). At prediction time each standardised input is clamped to ±6 sigma of the fitted window
(`inputClampSigma`), so a near-constant column that jumps cannot dominate the gate. Reports out-of-sample hit
rate, MAE and R². Small, dependency-free linear algebra with tests that recover known coefficients. The API trains it online:
every evaluated opportunity becomes a sample once its re-priced outcome is observable (`realizeExecution`).

### 5.2 LLM pattern miner (packages/llm)

- Input: a compact _market digest_ (per venue pair: spread stats, fee hurdle, hour-of-day profile, recent
  opportunity outcomes, current regression coefficients) and the last N paper trades. Raw ticks are never sent.
- Call (`providers/anthropic.ts`): `client.beta.messages.stream` + `finalMessage()` (streamed, one 10-minute
  deadline per run, a started generation is never re-sent) with **structured outputs** (`output_config.format`
  from the zod schema, `output_config.effort` = `LLM_EFFORT`), adaptive thinking (no `thinking` block is sent),
  prompt caching on the stable system prompt (`cache_control: ephemeral`), `max_tokens` 16 000, and
  `fallbacks: "default"` + beta header `server-side-fallback-2026-07-01` for the models that support it;
  `stop_reason === "refusal"` is returned as a refusal (no rules), `max_tokens` and unparseable output are
  errors. Details in `docs/LLM_PATTERNS.md`.
- Output: up to `maxRulesPerRun` (5) `PatternRule`s per run. Every rule is zod-validated, size/depth-capped,
  given a content-hash id, then backtested execution-aware on the chain's realised snapshots (re-scored every
  30 ticks). A rule is **activated** only if `n ≥ LLM_MIN_SAMPLES` (20) and `avgNetBps > 0`; otherwise it stays
  a candidate with its score and reason visible in the UI; a manually deactivated rule stays off.
- Models: an allow-list with pricing (`packages/llm/src/models.ts`: `claude-opus-5-5` default, `claude-sonnet-5-5`,
  `claude-haiku-5-5`, `claude-fable-5-2`, and the previous generation `claude-fable-5-1`, `claude-opus-5`,
  `claude-sonnet-5`). Dev/beta pick per request
  (`POST /api/patterns/mine { model }`), per session (`PUT /api/models/selected`) or at boot (`LLM_MODEL`). A cost
  meter converts usage to USD and enforces `LLM_DAILY_BUDGET_USD` (reset at 00:00 UTC). One run is in flight at a
  time; `LLM_MINE_INTERVAL_MIN > 0` mines both chains periodically.
- `LLM_PROVIDER=mock` returns deterministic schema-valid rules for CI/e2e and for running without an API key.
- The LLM never executes anything. It only proposes rules; the engine decides.

## 6. API (apps/api)

Fastify 5, ESM. The orchestrator runs one `ChainRuntime` per chain (feed manager → quotes → opportunities →
gate → paper engine → history) on a timer, and a `Hub` broadcasts to WebSocket clients.

REST (all JSON; `?chain=solana|ethereum` is accepted on every chain-scoped route and defaults to the active
chain; routes in `apps/api/src/routes/*.ts`, payload schemas in `@arb/core/wire`):

```
GET  /api/health                 HealthWire: ok, env, ts, uptimeSec, version, chains.{solana,ethereum}.{source, feeds[]}, llm
                                 (503 with the same body when ok is false)
GET  /api/config                 PublicConfigWire: env, chains, activeChain, notionalUsd, minNetBps, lrThresholdBps,
                                 gateMode, llm { enabled, provider, selectedModel, allowedModels } (no keys, URLs or paths)
GET  /api/chain  | PUT /api/chain {chain}        ChainWire (the view selector; both chains always run)
GET  /api/prices                 PricesWire = VenueQuoteWire[] (every quote badged with `source`)
GET  /api/opportunities          OpportunityViewWire[]: ranked by net bps, fee breakdown, breakevenBps, gate decision
GET  /api/paper/state            PaperStateWire: balances (bigint as strings), equity, PnL, metrics, equity curve
GET  /api/paper/trades?limit=    PaperTradeWire[] (default 200, capped at 1 000)
PUT  /api/paper/settings         { notionalUsd?, minNetBps?, autoTrade? } → PaperSettingsWire
                                 (notionalUsd must equal the quoted NOTIONAL_USD: quotes carry impact for that size only; else 400)
POST /api/paper/reset            body empty or {} → PaperStateWire
GET  /api/signals                SignalsWire: coefficients, intercept, OOS metrics, lastPredBps, samples, λ, refitEvery, window
GET  /api/patterns               PatternWire[]: { rule, score, status: candidate|active|rejected, source, reason? }
POST /api/patterns/mine          { model? } → MineResponseWire  (403 in prod)
PUT  /api/patterns/:id           { active: boolean } → PatternWire
GET  /api/models | PUT /api/models/selected { model }   ModelsWire { selected, allowed[] }  (403 in prod)
```

`MineResponseWire`: `runId` (`run_` + FNV-1a of the digest), `chain`, `provider`, `model`, `requestedModel`,
`effort`, `ts`, `patterns[]` (the run's proposals as the registry holds them), `rejected[] { index, reason }`,
`dropped`, `refused { category, explanation } | null`, `refusal` (text) `| null`, `usage { inputTokens,
outputTokens, cacheReadInputTokens, cacheCreationInputTokens, costUsd }`, `costUsd`, `spentTodayUsd`,
`remainingTodayUsd`, `trialsEvaluated` (every proposal ever scored on the chain), `notes` (≤ 500 chars),
`servedByFallback`.

WebSocket `/ws` (`apps/api/src/ws/hub.ts`): server → client envelopes `{ type, chain, ts, payload }` with
`type ∈ snapshot | quotes | opportunities | trade | paper_state | feed_status | patterns | chain_changed | signals`
(`WsEnvelopeSchema`). `snapshot` carries `{ quotes, opportunities, paperState, feeds, patterns, signals }`;
`quotes` and `opportunities` go out once per tick, `paper_state` every 10 ticks or after a trade, `signals`
after every refit. Clients send `{ type: 'hello', chain? }` (the only client message). All payloads are typed
in `@arb/core/wire` and validated with zod.

As implemented (`apps/api`, verified against `@arb/core/wire`):

- Response schemas: `HealthWire`, `PublicConfigWire`, `ChainWire`, `PricesWire`, `OpportunityViewWire[]`
  (opportunity + fee breakdown + `breakevenBps` + `gate`), `PaperStateWire`, `PaperTradesWire`,
  `PaperSettingsWire`, `SignalsWire`, `PatternWire[]`, `MineResponseWire` (`POST /api/patterns/mine`),
  `ModelsWire`. Bodies, queries and params are parsed with the `.strict()` form of the wire schemas.
- Errors are `{ error: { code, message, issues? } }` with no stack: 400 validation, 404 unknown route
  (JSON), 405 with `Allow`, 413 above the 16 KiB body limit, 415 for non-JSON bodies, 500 `internal_error`.
  Every response carries CSP and the other security headers of `docs/SECURITY.md` §3.4 (+ HSTS outside dev).
- `POST /api/patterns/mine`: 403 `llm_disabled` in prod before any other work, 429 `rate_limited` per-IP token
  bucket (burst 2, one token per 30 s, `Retry-After`) and 429 `budget_exceeded`, 409 `mining_in_progress` while
  a run is in flight, 400 `unknown_model`, 502 `provider_error` / `invalid_model_output`, 500 `invalid_digest`.
  `GET /api/models` and `PUT /api/models/selected` are 403 in prod too; `PUT` answers 400 `unknown_model`
  outside the allow-list.
- `PUT /api/patterns/:id {active}`: 404 `not_found`, 409 `not_eligible` unless the backtest bar
  (`LLM_MIN_SAMPLES`, positive average net bps) is met; manual deactivation sticks until re-activated.
- `/api/health` is the liveness probe (Dockerfile `HEALTHCHECK`, ECS container check, ALB target group): `ok` is
  true while the orchestrator is started and, once a chain has completed its first tick, every next tick completes
  within `max(3 × TICK_INTERVAL_MS, 5 s)` of the previous one. A tick that throws is logged and does not count, so
  a loop that fails on every cycle (or whose timer died) turns the answer into 503, with the same `HealthWire`
  body, and the task is replaced. A feed that is down does not: the tick still runs and reports it as down.
- Aggregate `source` in `/api/health` is `live | simulated | mixed | down`; a replayed file (`FEEDS=replay`)
  is reported as `simulated` at the aggregate level (`wireDataSource`) while every quote and feed status keeps
  `source: 'replay'`.
- WS: a `hello` (re)targets the connection and is answered with a fresh `snapshot`; a client without a
  chain follows the active chain (`chain_changed` goes to everyone). Close codes: 1003 invalid JSON,
  wrong message or binary frame; 1008 more than 10 messages/s (burst 20), no hello within 10 s, or the per-IP
  cap (`WS_MAX_CONNECTIONS_PER_IP`); 1009 frame > 64 KiB; 1013 global cap (`WS_MAX_CONNECTIONS`); 1001 on
  shutdown. Ping every 30 s, two missed pongs or > 1 MiB of unsent data → `terminate()`. A socket the server
  closes for cause or refuses at a cap is ignored from then on, still counts against both caps while it is
  open, and is terminated 1 s after its close frame if the peer has not finished the handshake.
- Shutdown (`SIGTERM`/`SIGINT` → `app.close()`): the hub closes every socket (1001, terminated after 1 s), then the
  orchestrator stops (timers and feeds off, queued history appends and the last `patterns.json` save awaited), and
  only then does the HTTP server drain; connections still busy after 3 s (a mining call waiting on the provider)
  are closed, and a provider answer that arrives after the stop is dropped (`503 shutting_down`). If the close has
  still not finished after 10 s the process stops the state again (bounded to 2 s) and exits 1.

## 7. Dashboard (apps/web)

React 19 + Vite + Tailwind (`apps/web`, test ids in `apps/web/README.md`). Single page, two columns on desktop,
one on phones:

1. **Header**: chain segmented control (Solana / Ethereum → `PUT /api/chain` + WS re-hello), environment badge,
   data-source badge (LIVE / SIMULATED / MIXED / DOWN, with per-feed health in its tooltip), WebSocket status
   badge, model picker (dev/beta only → `PUT /api/models/selected`).
2. **Notices**: a "Simulated market data" notice whenever the source is SIMULATED; dismissable API error banner.
3. **Exchange area**: venue table (buy, sell, LP/taker bps, network fee USD, impact bps, age, source, quote asset;
   a venue whose quote was withdrawn keeps a row without prices that shows its feed health, e.g. `down`)
   and ranked _opportunity cards_ showing gross and mid spread, each fee line, net USD/bps, breakeven, the
   execution class (atomic / inventory) and the gate decision with its reasons, LR prediction and matched patterns.
4. **Price chart**: mid price per venue over the last 60 minutes of the quotes stream; legend toggles series.
5. **Paper trading**: equity, PnL, trades, win-rate and drawdown tiles; equity / realised-PnL curve; per-venue
   balances; trades table; settings form (min net bps, auto-trade; the notional is shown read-only as the quoted
   size) and a two-step reset.
6. **Signals**: OOS hit rate / MAE / R² / samples, last prediction, coefficient bar chart.
7. **LLM patterns** (dev/beta): mine button with model select, last-run summary (trials, tokens, cost,
   refusal banner), candidate/active/rejected rule cards with pretty-printed rule, score, reason and activate
   toggle; prod shows a "disabled" note.
   The store (`src/state/store.ts`) is keyed by chain; while the socket is down REST is polled every 5 s, health every 15 s;
   a config request that failed at page load is retried every 5 s until it succeeds.
   The socket client also treats silence as a failure: no valid envelope for 3 tick intervals (at least 15 s, at
   most 180 s) closes the socket and reconnects, so a half-open connection falls back to polling.

## 8. Environments

|           | dev                                 | beta                                        | prod                           |
| --------- | ----------------------------------- | ------------------------------------------- | ------------------------------ |
| `APP_ENV` | `dev`                               | `beta`                                      | `prod`                         |
| Feeds     | simulated by default, live optional | live preferred, simulated fallback (badged) | live required, no fallback     |
| LLM miner | on, model picker                    | on, model picker                            | **off** (package not loaded)   |
| Gate      | LR or patterns                      | LR or patterns                              | LR only                        |
| Secrets   | `.env`                              | AWS Secrets Manager                         | AWS Secrets Manager            |
| CORS      | `*` (default)                       | `CORS_ORIGIN` required, no `*`              | `CORS_ORIGIN` required, no `*` |
| Logging   | pretty, debug                       | JSON, info + feed-down alarm                | JSON, info + CloudWatch alarms |

Config is parsed once with zod (`apps/api/src/config.ts`); invalid config fails fast at boot with one aggregated
message. Every variable, default and prod rule is in `docs/ENVIRONMENTS.md`.

## 9. Security and blockchain principles (see docs/BLOCKCHAIN_PRINCIPLES.md, docs/SECURITY.md)

No private keys anywhere; paper engine has no signer type at all. RPC usage is read-only (`eth_call`,
`eth_feeHistory`, `getMultipleAccounts`, `getRecentPrioritizationFees`, quote endpoints). bigint for amounts;
explicit decimals; slippage bounds and quote-freshness deadlines are modelled even though nothing is sent;
deterministic trade and run ids; rate limiting and backoff on every external call; circuit breaker on feed
failure; audit log of every paper trade and mining run; secrets only via env/Secrets Manager; `.env*`
git-ignored; dependency pinning.

## 10. Testing strategy (see docs/TESTING.md)

Unit (core, llm, feeds parsers with fixtures in the documented shapes) → integration (api with simulated feeds,
WebSocket) → e2e (Playwright against the dashboard in simulated mode, `e2e/*.spec.ts`) → infra (`cdk synth`) →
validation (`pnpm backtest -- --write-docs` produces `docs/VALIDATION.md`). Each of the four acceptance steps
maps to named tests (`docs/agents/testing-checklist.md`). No test touches the network.

## 11. Design tradeoffs

Every row is a choice that could reasonably have gone the other way. "Cost" is what we gave up and how it is
mitigated. These are also summarised in the README.

| #   | Decision                                                                                                 | Alternative(s)                                                              | Why we chose it                                                                                                                                                   | Cost / mitigation                                                                                                                                                                                                                                 |
| --- | -------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | **One TypeScript monorepo** for engine, feeds, LLM, API, dashboard and infra (ADR-0001)                  | C++/Rust hot path (as in the 2021 equities engine); Python for the ML parts | One toolchain, one test runner, shared types between server and UI; the project's point is the end-to-end flow and the LLM integration, not microsecond execution | Not an HFT engine. Quote parsing and the opportunity scan are allocation-light but unoptimised; the README notes where a native hot path would go                                                                                                 |
| 2   | **Paper-only, no signer anywhere** (ADR-0002)                                                            | Testnet execution; a "dry-run" flag on a real signer                        | Zero chance of losing funds; a reviewer can verify safety by grepping; no key management surface                                                                  | PnL is a model, not a track record. Realism is recovered by modelling latency, re-pricing, atomic reverts and fill failure, with the assumptions and resulting win-rate band published in `docs/VALIDATION.md`                                    |
| 3   | **Both chains run concurrently; switching selects the view** (ADR-0005)                                  | One active chain with reconfiguration on switch                             | Instant switch, independent failure domains, trivially testable                                                                                                   | Twice the open feeds and memory; per-chain paper ledgers that cannot be netted against each other                                                                                                                                                 |
| 4   | **Simulated feed is first-class** (deterministic, seeded)                                                | Live-only with recorded fixtures                                            | Tests and CI are reproducible and need no network (this build environment blocks exchange hosts); the dashboard works in a demo                                   | Sim-to-real gap. Mitigated by badging every quote with its source, by replay of recorded JSONL, and by recorded-message parser tests for every live adapter                                                                                       |
| 5   | **LLM proposes rules in a closed DSL; a deterministic backtest decides** (ADR-0004)                      | Let the model write strategy code; let an agent place paper trades directly | Hallucination-proof (unknown features fail validation), auditable (a rule is a few lines of JSON with a score), comparable with the regression on the same scorer | Expressiveness is bounded by `FEATURE_NAMES`; genuinely novel signals need a human to add a feature first (playbook provided)                                                                                                                     |
| 6   | **One structured-output request per mining run over a compact digest**                                   | Streaming raw ticks; multi-turn agent with tools                            | Predictable cost (daily USD budget), prompt caching on the stable system prompt, no tool-use attack surface                                                       | Less context for the model; the digest must be well designed. Raw ticks would cost orders of magnitude more tokens                                                                                                                                |
| 7   | **Closed-form ridge regression, walk-forward, no ML dependency** for prod                                | Gradient boosting, small neural net, external ML service                    | Explainable coefficients, deterministic, tiny, no look-ahead by construction; prod gets a model operators can read                                                | Linear models miss regime non-linearity. In dev/beta the LLM rules cover some of that; prod deliberately does not                                                                                                                                 |
| 8   | **Model DEX↔CEX (inventory) arbitrage next to DEX↔DEX (atomic)** (ADR-0003)                              | Atomic-only                                                                 | Real desks run inventory arbitrage; it is where most SOL/ETH spread actually lives                                                                                | Non-atomic legs carry inventory and rebalancing risk; modelled with a configurable rebalance cost and labelled in the UI. USDT/USDC/USD are treated as USD with a basis parameter                                                                 |
| 9   | **Keyless REST pool mids + constant-product impact for Solana venues, Jupiter quotes as slow overrides** | Per-venue Jupiter quote on every tick                                       | Jupiter's free budget is 0.5–1 request/s; pool REST endpoints are keyless and fast                                                                                | Impact is an estimate from TVL between Jupiter refreshes; shown as such in the fee breakdown                                                                                                                                                      |
| 10  | **Public keyless RPC defaults with viem `fallback()`; own nodes for prod**                               | Require provider keys                                                       | Zero-config dev experience; prod guidance points to Node Runners in the same AZ                                                                                   | Public endpoints rate-limit and vanish; the feed manager treats them as unreliable and the docs give the paid/self-hosted paths                                                                                                                   |
| 11  | **In-memory history, patterns and paper state; optional JSONL append**                                   | Postgres/DynamoDB from day one                                              | A single-process paper system does not need a database; fewer moving parts to deploy and review                                                                   | A restart loses history unless `HISTORY_DIR` is set; **horizontal scaling is not supported**: each API task is an independent replica with its own ledger, so prod runs one task with fast replacement rather than N tasks behind a load balancer |
| 12  | **ECS Fargate + CDK** for the app, **Node Runners** for nodes (ADR-0006)                                 | EKS; Copilot; Terraform; Amazon Managed Blockchain                          | No cluster to operate, same language as the app, nodes maintained by AWS samples; AMB is retiring and Copilot is end-of-support                                   | Vendor-specific; Terraform users must port one small stack                                                                                                                                                                                        |
| 13  | **Self-hosted nodes recommended for prod, hosted RPC for dev/beta**                                      | Hosted RPC everywhere                                                       | Latency to the node is the lever an arbitrage system actually controls; the original project ran local nodes for this reason                                      | $570/month (Ethereum) to $2,000–3,300/month (Solana) plus operations; the cheap path is documented                                                                                                                                                |
| 14  | **`bigint` for every token amount**                                                                      | `number` or a decimal library                                               | Exact lamports/wei/USDC units, no float drift in balances and fees                                                                                                | No `Math.*`, JSON cannot carry it: wire converters serialise amounts as strings; prices and statistics stay `number`                                                                                                                              |
| 15  | **Prod cannot load the LLM package or force `LLM_ENABLED`**                                              | A runtime flag                                                              | Cost and behaviour in prod are predictable; promotion goes through dev/beta by design                                                                             | Less flexibility: experimenting in prod requires a deploy of a different environment                                                                                                                                                              |
| 16  | **zod at every boundary** (env, HTTP, WS, LLM output, fixtures)                                          | Trust internal types                                                        | Runtime guarantees for everything that crosses a process boundary; DoS-resistant caps on rule depth/size                                                          | CPU on hot paths; mitigated by validating on ingest, not on every broadcast                                                                                                                                                                       |
| 17  | **Packages export TypeScript source (`exports` → `src/*.ts`), bundle the API with esbuild**              | Per-package `tsc` builds with project references                            | No build step in dev/tests, no stale `dist` confusion for agents, one artefact for Docker                                                                         | No incremental builds (irrelevant at this size); the API bundle externalises third-party packages, so the runtime image installs them                                                                                                             |
| 18  | **Strict TypeScript, type-aware ESLint, exact dependency pins**                                          | Looser config, caret ranges                                                 | Catches whole classes of bugs (floating promises, unsafe `any`, missing `import type`), reproducible installs                                                     | Friction for contributors and more frequent manual upgrades                                                                                                                                                                                       |
| 19  | **No network in tests; live adapters tested with recorded fixtures**                                     | Live integration tests in CI                                                | Reproducible, fast, runs in this sandbox                                                                                                                          | Adapter drift (an exchange changes a field) is caught only by the opt-in live smoke tests, not by CI                                                                                                                                              |
