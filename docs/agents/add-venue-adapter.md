# Playbook: add a venue adapter

1. **Define the venue** in `packages/core/src/venues.ts`: add the id to `SOLANA_VENUE_IDS` / `ETHEREUM_VENUE_IDS`
   (and `CEX_VENUE_IDS` for an exchange, whose id is shared by both chains), its LP/taker fee in
   `DEX_LP_FEE_BPS` or `CEX_TAKER_FEE_BPS`, its compute units / gas units in `SOLANA_CU_LIMITS` /
   `ETHEREUM_GAS_UNITS`, and the `VENUES` entry (label, quote asset, fee note). `VenueIdSchema` in `wire.ts`
   derives from these lists. Ids are plain (`raydium`, `uniswap-v3-500`).
2. **Write the adapter** in `packages/feeds/src/cex/<name>.ts` (a `CexProtocol` for the shared `CexFeed`) or
   `packages/feeds/src/dex/<chain>/` (extend `solana/onchain.ts` + `jupiter.ts` or `ethereum/adapter.ts`, or add a
   new `FeedAdapter { id, chain, kind, venues, start(sink), stop() }`):
   - connect/poll with `withRetry` + `RateLimiter` from `packages/feeds/src/util/`, `fetchJson` (host allow-list,
     https only) or `ReconnectingWebSocket`;
   - parse raw payloads with a zod schema in the adapter file; unknown shapes throw `FeedParseError`;
   - emit `VenueQuote` with `source: 'live'`, `ts`, and a fee breakdown through core `quoteFromCexTick` /
     `quoteFromDexMid` / `quoteFromDexAmounts`; emit `FeedStatus` transitions and `NetworkFeeState` to the sink.
3. **Fixtures**: for an exchange add 2–3 frames in the documented shape (no keys!) to
   `packages/feeds/src/cex/__fixtures__/<name>.json` and a parser test that asserts the produced `VenueQuote`
   numerically (price, fee bps, decimals). For on-chain data add an encoder to `dex/solana/encoders.ts` or a
   fake-node reply in `dex/ethereum/ethereum.test.ts`; REST discovery shapes go in `dex/solana/discoveryFixtures.ts`.
   The opt-in recorder (`pnpm --filter @arb/scripts record-fixtures`) can capture real payloads outside the sandbox.
4. **Simulator parity**: add the venue to `packages/core/src/sim/venueProfiles.ts` (basis, depth/TVL, latency) so
   the simulated feed also produces it. Add it to the venue lists in `e2e/helpers.ts` and `apps/web/src/lib/venues.ts`
   if it should appear by default.
5. **Register** it in `packages/feeds/src/registry.ts` (`SOLANA_DEX_VENUE_IDS` / `ETHEREUM_DEX_VENUES` /
   `createSharedCexFeeds`, and the `FeedsConfigSchema` venue enums) so `CEX_VENUES` / `SOLANA_VENUES` /
   `ETH_VENUES` accept it, and add its host to the README allow-list of `packages/feeds`.
6. **Docs**: add a row to the venue tables in `docs/ARCHITECTURE.md` §3.2 and `packages/feeds/README.md`, note
   rate limits in the adapter header comment, and list the host in `docs/SECURITY.md` §3.1 if it is new.
