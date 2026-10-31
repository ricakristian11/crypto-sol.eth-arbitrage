# @arb/core

Pure domain logic for the paper-trading arbitrage platform: no network, filesystem, timers, logging or
`process.env`. The only dependency is zod. Token amounts are `bigint` in smallest units; numbers are used
for prices, bps and statistics only. Every source of randomness is a seeded PRNG (`createRng`).

## Module map

| Module | Exports (main ones) |
|---|---|
| `types.ts`, `tokens.ts`, `venues.ts`, `errors.ts` | `Chain`, `VenueQuote`, `Opportunity`, `PaperTrade`, `PaperState`, token mints/addresses and decimals, the venue registry (`VENUES`, `venuesForChain`, `getVenue`, `executionClassFor`, `pairKey`), typed `CoreError` subclasses |
| `money.ts`, `rng.ts` | `parseUnits`, `formatUnits`, `mulBps`, `bigintToUsd`, `usdToUnits`; `createRng` (mulberry32), `seedFromString` |
| `fees.ts`, `quotes.ts` | network-fee and impact models; `quoteFromCexTick`, `quoteFromDexMid`, `quoteFromDexAmounts`, `referenceMid` |
| `arbitrage.ts`, `history.ts` | `evaluatePair`, `findOpportunities`; `History` ring buffer with at-or-before lookups, `realizeOutcome`, `realizeExecution` |
| `features/*` | `FEATURE_NAMES` (closed set), `computeFeatures` (no look-ahead), `describeFeatures` |
| `regression/*` | `linalg` (Cholesky / Gaussian `solve`), `fitRidge`, `RidgeSignal` (walk-forward) |
| `rules/*` | `PatternRuleSchema` (zod, depth ≤ 3, ≤ 8 conditions), `evaluateRule` (tree walker, no eval), `normalizeRule` / `stableRuleId` |
| `backtest.ts`, `strategy.ts` | `backtest` (same scorer for rules and regression), `gate` (modes `lr`, `lr-or-rules`, `lr-and-rules`) |
| `paper/*` | `PaperConfigSchema`, `PaperEngine` (bigint ledger per venue, latency, re-pricing, reverts, fill failure) |
| `sim/*` | `MarketSimulator`, `SOLANA_PROFILE` / `ETHEREUM_PROFILE`, `runSimulatedSession` (end-to-end harness) |
| `wire.ts` (`@arb/core/wire`) | zod schemas for every REST payload and the WebSocket envelope union; `toWire` / `fromWire` serialise `bigint` as decimal strings. Imports only zod, schemas and types |

## Key formulas

* **Solana network fee** = `signatures × 5 000` + `ceil(cuLimit × cuPriceMicroLamports / 1e6)` (+ Jito tip) lamports; CU
  defaults Raydium 60k, Orca 180k, Meteora 180k, Jupiter 300k. **Ethereum** = `gasUnits × (baseFee + priorityFee)` wei;
  gas defaults Uniswap V3 130k, Sushi V2 110k, Curve 180k. Both converted to USD at the base mid.
* **LP / taker fees** (bps): Uniswap 5 / 30, Sushi 30, Curve 4, Raydium 25, Orca 30, Meteora 20, Jupiter 0 (inside
  `outAmount`); CEX base tier Oct 2026: Binance 10, Coinbase 90, Kraken 80.
* **Constant product**: `out = y·Δx(1−f) / (x + Δx(1−f))` on virtual reserves (TVL split 50/50 at the mid), exact
  bigint arithmetic. CEX slippage is 0 up to the top-of-book notional, then linear bps per extra $10k.
* **Opportunity** (per ordered pair on one chain, notional N): `baseBought = N / A.buyPrice`,
  `grossOut = baseBought × B.sellPrice`, `grossBps = (B.sellPrice / A.buyPrice − 1) × 1e4`,
  `netUsd = grossOut − N − networkFees − rebalance`, `netBps = netUsd / N × 1e4`. The fee lines
  (LP/taker, network, impact, rebalance) sum exactly so that `netUsd = baseBought × (B.mid − A.mid) − totalFees`
  and `breakevenBps = totalFees / (baseBought × A.mid) × 1e4` is the mid-to-mid spread at which `netUsd = 0`.
* **Ridge**: `β = (ZᵀZ + λI)⁻¹Zᵀ(y − ȳ)` on standardised features (constant columns get β = 0, so λ = 0 stays
  well-posed); `RidgeSignal` scores each sample out-of-sample before storing it and refits every `refitEvery`
  samples on a trailing window, reporting OOS hit rate, MAE and R².

## Execution model

DEX→DEX on one chain is **atomic**: after `latencyMs` both legs are re-priced from history at the first observed
state after the send; if the re-priced net ≤ 0 the transaction reverts and only the network fees are lost. Any CEX
leg makes the trade **inventory**: both legs fill at the re-priced levels, win or lose, with a `rebalanceCostBps`
(default 2) charge. An independent fill failure (competition) costs the network fees only and its probability
grows with the expected net: `min(max, base + slope × expectedNetBps)`. One execution per venue pair is in flight at
a time; trade ids are `chain-000001…`, so a run is fully reproducible from its seed.

## Tuned defaults (paper/config.ts, sim/venueProfiles.ts)

| | Solana | Ethereum |
|---|---|---|
| latency | 600 ms | 12 000 ms (one block) |
| fill failure base / slope / cap | 0.30 / 0.01 per bps / 0.60 | 0.40 / 0.015 per bps / 0.80 |
| 2 h, seed 42, $1 000, minNetBps 5, lr threshold 2 | 100–190 trades, win rate 0.46–0.56 | 25–50 trades, win rate 0.05–0.20 |

Solana's realised failure rate (≈ 0.40–0.50) matches the 40–60 % of bot transactions that land there; Ethereum's
reflects non-integrated searchers landing 0.20–0.50 of contested opportunities and, re-priced a full block later,
is a losing game, which the session test asserts rather than hides. Other defaults: notional $1 000, minNetBps 5,
seed $5 000 quote + $5 000 base per venue, max quote age 5 s (Solana) / 30 s (Ethereum).

## Tests

`pnpm --filter @arb/core test` runs 23 files / 133 tests in ≈ 7 s, including property tests (identical quotes ⇒ every
opportunity loses), no-look-ahead checks for features and the walk-forward regression, exact bigint accounting for
the paper engine, wire round-trips for every bigint-bearing type, and a 2-hour end-to-end simulated session.
