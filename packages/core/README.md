# @arb/core

Pure domain logic for the paper-trading arbitrage platform: no network, filesystem, timers, logging or
`process.env`. The only dependency is zod. Token amounts are `bigint` in smallest units; numbers are used
for prices, bps and statistics only. Every source of randomness is a seeded PRNG (`createRng`).

## Module map

| Module                                            | Exports (main ones)                                                                                                                                                                                                                                                                                                       |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `types.ts`, `tokens.ts`, `venues.ts`, `errors.ts` | `Chain`, `VenueQuote`, `Opportunity`, `PaperTrade`, `PaperState`, token mints/addresses and decimals, the venue registry (`VENUES`, `venuesForChain`, `getVenue`, `executionClassFor`, `pairKey`), typed `CoreError` subclasses                                                                                           |
| `money.ts`, `rng.ts`                              | `parseUnits`, `formatUnits`, `mulBps`, `toUsd` (= `bigintToUsd`), `usdToUnits`; `createRng` (mulberry32), `seedFromString`                                                                                                                                                                                                |
| `fees.ts`, `quotes.ts`                            | network-fee and impact models; `quoteFromCexTick`, `quoteFromDexMid`, `quoteFromDexAmounts`, `referenceMid`                                                                                                                                                                                                               |
| `arbitrage.ts`, `history.ts`                      | `evaluatePair`, `findOpportunities`; `History` ring buffer with at-or-before lookups, `realizeOutcome`, `realizeExecution`                                                                                                                                                                                                |
| `features/*`                                      | `FEATURE_NAMES` (closed set), `computeFeatures` (no look-ahead), `describeFeatures`                                                                                                                                                                                                                                       |
| `regression/*`                                    | `linalg` (Cholesky / Gaussian `solve`), `fitRidge`, `RidgeSignal` (walk-forward)                                                                                                                                                                                                                                          |
| `rules/*`                                         | `PatternRuleSchema` and `PatternRuleProposalSchema` (zod, depth ≤ 3, ≤ 8 conditions, unrolled to a fixed depth so a 50 000-deep input fails without recursion), `evaluateRule` (tree walker, no eval), `normalizeRule` (re-validates) / `stableRuleId`                                                                    |
| `backtest.ts`, `strategy.ts`, `digest.ts`         | `backtest` (same scorer for rules and regression; `execution` option applies atomic reverts and fill failure as expected values), `scoreSnapshot`, `gate` (modes `lr`, `lr-or-rules`, `lr-and-rules`); `buildDigest` (closed, numbers-and-enums-only market summary for the LLM miner, validated by `MarketDigestSchema`) |
| `paper/*`                                         | `PaperConfigSchema`, `PaperEngine` (bigint ledger per venue, latency, re-pricing, reverts, fill failure)                                                                                                                                                                                                                  |
| `sim/*`                                           | `MarketSimulator`, `SOLANA_PROFILE` / `ETHEREUM_PROFILE`, `runSimulatedSession` (end-to-end harness)                                                                                                                                                                                                                      |
| `wire.ts` (`@arb/core/wire`)                      | zod schemas for every REST payload (including `?chain=` / `?limit=` queries and the `/api/prices`, `/api/paper/trades` arrays), the WebSocket envelope union and `MarketDigestSchema`; `toWire` / `fromWire` serialise `bigint` as decimal strings. Imports only zod, schemas, the venue registry and types               |

## Key formulas

- **Solana network fee** = `signatures × 5 000` + `ceil(cuLimit × cuPriceMicroLamports / 1e6)` (+ Jito tip) lamports; CU
  defaults Raydium 60k, Orca 180k, Meteora 180k, Jupiter 300k. **Ethereum** = `gasUnits × (baseFee + priorityFee)` wei;
  gas defaults Uniswap V3 130k, Sushi V2 110k, Curve 180k. Both converted to USD at the base mid.
- **LP / taker fees** (bps): Uniswap 5 / 30, Sushi 30, Curve 4, Raydium 25, Orca 30, Meteora 20, Jupiter 0 (inside
  `outAmount`); CEX base tier Oct 2026: Binance 10, Coinbase 90, Kraken 80.
- **Constant product**: `out = y·Δx(1−f) / (x + Δx(1−f))` on virtual reserves (TVL split 50/50 at the mid), exact
  bigint arithmetic. CEX slippage is 0 up to the top-of-book notional, then linear bps per extra $10k.
- **Opportunity** (per ordered pair on one chain, notional N): `baseBought = N / A.buyPrice`,
  `grossOut = baseBought × B.sellPrice`, `grossBps = (B.sellPrice / A.buyPrice − 1) × 1e4`,
  `netUsd = grossOut − N − networkFees − rebalance`, `netBps = netUsd / N × 1e4`. The fee lines
  (LP/taker, network, impact, rebalance) sum exactly so that `netUsd = baseBought × (B.mid − A.mid) − totalFees`
  and `breakevenBps = totalFees / (baseBought × A.mid) × 1e4` is the mid-to-mid spread at which `netUsd = 0`.
- **Ridge**: `β = (ZᵀZ + λI)⁻¹Zᵀ(y − ȳ)` on standardised features (constant columns get β = 0, so λ = 0 stays
  well-posed); `RidgeSignal` scores each sample out-of-sample before storing it and refits every `refitEvery`
  samples on a trailing window, reporting OOS hit rate, MAE and R².

## Execution model

DEX→DEX on one chain is **atomic**: after `latencyMs` both legs are re-priced from history at the first observed
state after the send; if the re-priced net ≤ 0 the transaction reverts and only the network fees are lost. Both
legs execute from one wallet, so the quote leaves the buy venue's balance and returns there plus the net (nothing
is parked on the sell venue). Any CEX leg makes the trade **inventory**: both legs fill at the re-priced levels,
win or lose, with a `rebalanceCostBps` (default 2) charge, and the fill is rebalanced in the same settlement (the
bought base moves to the sell venue, the notional moves back), so the sell venue's quote changes by the realised
net and nothing else moves: venues keep their seeded split and a one-directional flow cannot drain one. Transfer
time is not modelled (the rebalance is instantaneous). If the re-priced leg needs more base than the sell venue
holds, the execution fails (fees only). A leg whose quote at the re-pricing time is older than the chain's max quote age (a stalled feed) has no
usable quote: the execution fails (fees only) and no training sample is recorded. An independent fill failure
(competition) costs the network fees only and its probability grows with the
expected net: `min(max, base + slope × expectedNetBps)`. One execution per venue pair is in flight at a time, and
funds committed to pending executions are reserved per venue, so balances can never go negative. The equity mark
is owned by `observeMid()` (the chain reference mid); settlement never re-marks at the traded pair's own mids.
Trade ids are `chain-000001…`, so a run is fully reproducible from its seed.

## Tuned defaults (paper/config.ts, sim/venueProfiles.ts)

|                                                                | Solana                                          | Ethereum                                    |
| -------------------------------------------------------------- | ----------------------------------------------- | ------------------------------------------- |
| latency                                                        | 600 ms                                          | 12 000 ms (one block)                       |
| fill failure base / slope / cap                                | 0.25 / 0.01 per bps / 0.55                      | 0.40 / 0.015 per bps / 0.80                 |
| 2 h at 1 s ticks, 6 seeds, $1 000, minNetBps 5, lr threshold 2 | 169–357 trades, win rate 0.51–0.57, +$110…+$233 | 10–61 trades, win rate 0.03–0.20, −$15…−$75 |
| seed 42 (the session test's reference run)                     | 165 trades, win rate 0.57, +$124                | 40 trades, win rate 0.15, −$52              |

Solana's realised failure rate (0.38–0.47) sits at the optimistic end of the 40–60 % of bot transactions that
fail there, which is what the 50–65 % win-rate band of ARCHITECTURE §3.5 requires: filled Solana trades win
95–99 % of the time (600 ms rarely erases a 2–15 s dislocation), so the Solana win rate is essentially
(1 − failure rate) × 0.97 and is a statement about that parameter, not about the gate (disabling the regression
gate moves it by a few points). Ethereum reflects non-integrated searchers landing 0.20–0.50 of contested
opportunities and, re-priced a full block later, is a losing game in which the gate is what limits the loss
(it trades a quarter of the gate-less opportunities and loses 2–5× less per considered one); the session test
asserts both pictures rather than hiding them. `backtest(…, { execution })` scores recorded snapshots with the
same revert / fill-failure model and reproduces the paper win rates; the raw score (no execution model) is an
upper bound used for diagnostics only. Other defaults: notional $1 000, minNetBps 5, seed $5 000 quote +
$5 000 base per venue, max quote age 5 s (Solana) / 30 s (Ethereum).

## Tests

`pnpm --filter @arb/core test` runs the package's suite in ≈ 10 s (current counts are in `docs/TESTING.md`), including property tests (identical quotes ⇒ every
opportunity loses), no-look-ahead checks for features and the walk-forward regression, exact bigint accounting for
the paper engine, wire round-trips for every bigint-bearing type, and a 2-hour end-to-end simulated session.
