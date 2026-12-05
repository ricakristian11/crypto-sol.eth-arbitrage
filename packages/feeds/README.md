# @arb/feeds

Venue price adapters for the paper-trading platform (ARCHITECTURE §4): every adapter implements
`FeedAdapter { id, chain, kind, venues, start(sink), stop() }` and delivers core `VenueQuote`s,
`FeedStatus` transitions and `NetworkFeeState`s to a `FeedSink`. `FeedManager` owns the adapters of
one chain, tracks per-venue health (`live | stale | down`) from update age and applies the
environment policy (dev/beta may substitute badged simulated quotes; prod never does).
`registry.ts` turns a zod-validated `FeedsConfig` (built by the API from env) into adapters; the
venue → endpoint mapping is fixed there and never comes from a client. No `process.env` is read here.

| Adapter (id)               | Venues                                                         | Endpoint                                                                                                                                                                                                                          | Notes                                                                                                                                                                 |
| -------------------------- | -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `binance` (view per chain) | binance                                                        | `wss://data-stream.binance.vision/stream?streams=solusdt@bookTicker/ethusdt@bookTicker`; probe `GET https://data-api.binance.vision/api/v3/ping`, on 451 → `wss://stream.binance.us:9443`                                         | string prices, 23 h proactive reconnect, ≤ 5 msg/s                                                                                                                    |
| `coinbase`                 | coinbase                                                       | `wss://advanced-trade-ws.coinbase.com` (`ticker` + `heartbeats` for SOL-USD, ETH-USD)                                                                                                                                             | ≤ 8 msg/s                                                                                                                                                             |
| `kraken`                   | kraken                                                         | `wss://ws.kraken.com/v2` (`ticker`, `event_trigger: bbo`)                                                                                                                                                                         | JSON numbers, `{"method":"ping"}` keepalive, resubscribe on reconnect                                                                                                 |
| `solana-onchain`           | raydium, orca, meteora                                         | discovery: `api-v3.raydium.io/pools/info/mint` + `/pools/key/ids`, `api.orca.so/v2/solana/pools`, `dlmm.datapi.meteora.ag/pools` (cached 5 min); prices: one `getMultipleAccounts` per tick + `getRecentPrioritizationFees` (p75) | SPL vault u64 @64, Whirlpool `sqrt_price` u128 @65 (fee_rate u16 @45), LbPair `active_id` i32 @76 / `bin_step` u16 @80; offsets documented in `dex/solana/layouts.ts` |
| `jupiter`                  | jupiter (+ overrides for the three DEXes)                      | `GET https://api.jup.ag/swap/v2/order`, `GET /swap/v1/quote?onlyDirectRoutes=true&dexes=<label>`, `/swap/v1/program-id-to-label` at boot                                                                                          | 0.5 req/s keyless, 1 req/s with `x-api-key`; fresh per-DEX amounts override the TVL estimate                                                                          |
| `ethereum-dex`             | uniswap-v3-500, uniswap-v3-3000, sushiswap-v2, curve-tricrypto | viem `fallback(http(urls))` + Multicall3; QuoterV2 `quoteExactInputSingle`, Router02 `getAmountsOut`, Curve `get_dy`; `eth_feeHistory(10, [50])` for the gas model                                                                | one poll per 12 s block; boot checks: factory `getPool`, `feeAmountTickSpacing`, Curve `coins(i)`                                                                     |
| `simulated`                | all venues of the chain                                        | core `MarketSimulator` on the injected clock                                                                                                                                                                                      | deterministic by seed, `source: 'simulated'`                                                                                                                          |
| `replay`                   | all venues of the chain                                        | JSONL written by `HistoryRecorder` (`<dir>/<chain>-<day>.jsonl`)                                                                                                                                                                  | speed factor, `source: 'replay'`, re-stamped timestamps                                                                                                               |

All outbound calls go through `withRetry` (full-jitter backoff), a `RateLimiter`, `fetchJson`
(https-only host allow-list, timeout, body cap, zod) or `ReconnectingWebSocket` (`ws` with 1 MiB
`maxPayload`, handshake timeout, heartbeat watchdog that `terminate()`s, backoff reset after 30 s,
resubscribe hook, outbound throttle, max connection age). Every timer uses the injected `Clock`.

Solana pool discovery (`dex/solana/discovery.ts`) is stale-while-revalidate with a negative cache: an
expired entry is served immediately and refreshed in the background, a failed load backs off (30 s,
doubling to the TTL), and `solana-onchain` resolves its three venues independently and keeps reading
the pools it already knows, so a slow or failing REST host cannot stall the 1 s on-chain tick.
Each Solana RPC attempt is bounded at 5 s (`DEFAULT_SOLANA_RPC_TIMEOUT_MS`) and then retried.

## Fixtures and tests

`cex/__fixtures__/*.json` hold frames in the documented shape of each exchange (field names as in
ARCHITECTURE §4) with synthetic values; parser tests assert the numeric `VenueQuote` output.
On-chain accounts and the DEX REST responses are synthetic too: this sandbox blocks every exchange,
DEX and RPC host, so `dex/solana/encoders.ts` writes account bytes at the verified offsets and
`dex/solana/discoveryFixtures.ts` mirrors the REST shapes. The Ethereum tests run viem against a
fake EIP-1193 node that ABI-decodes each call (including `aggregate3` batches) and encodes replies.
`ReconnectingWebSocket` is tested against a real `ws` server on 127.0.0.1 (loopback only).
`pnpm --filter @arb/feeds test` needs no network.

## Live smoke test (opt-in)

```
LIVE_FEEDS=1 pnpm --filter @arb/feeds exec vitest run live
```

`src/live.test.ts` connects to the real endpoints for ≈ 15 s per adapter and is skipped unless
`LIVE_FEEDS=1`. Optional `SOLANA_RPC_URL`, `ETH_RPC_URL` (comma-separated list = viem fallback).

## Host allow-list for live mode

`data-stream.binance.vision`, `data-api.binance.vision`, `stream.binance.us`,
`advanced-trade-ws.coinbase.com`, `ws.kraken.com`, `api-v3.raydium.io`, `api.orca.so`,
`dlmm.datapi.meteora.ag`, `api.jup.ag`, plus the configured Solana RPC host
(default `api.mainnet-beta.solana.com`) and Ethereum RPC host(s) (default `ethereum-rpc.publicnode.com`).
`JUPITER_API_KEY` is only ever sent to `api.jup.ag`.

## Deviations from the spec

`FeedSnapshot.dataSource` has a fifth value, `replay`, so inside the feeds package a replayed file is
never confused with live data. The API maps it to `simulated` on the wire (`wireDataSource` in
`apps/api/src/runtime/orchestrator.ts`), so the dashboard badges a replay as SIMULATED.
