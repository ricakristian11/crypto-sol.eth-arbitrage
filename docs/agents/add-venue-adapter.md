# Playbook: add a venue adapter

1. **Define the venue** in `packages/core/src/venues.ts`: id (`<source>:<market>`), chain, kind, label, fee bps.
2. **Write the adapter** in `packages/feeds/src/<cex|dex>/<name>.ts` implementing `FeedAdapter`:
   * connect/poll with `withRetry` + `RateLimiter` from `packages/feeds/src/util/`;
   * parse raw messages with a zod schema (`schemas.ts` next to the adapter);
   * emit `VenueQuote` with `source: 'live'`, `ts`, and a fee breakdown; emit `FeedStatus` transitions.
3. **Record a fixture**: save 2–3 real raw messages (no keys!) under `__fixtures__/<name>/` and write a parser
   test that asserts the produced `VenueQuote` numerically (price, fee bps, decimals).
4. **Simulator parity**: add the venue to `packages/core/src/sim/venueProfiles.ts` so the simulated feed also
   produces it (basis, depth, latency). Add it to the e2e expectations if it should appear by default.
5. **Register** it in `packages/feeds/src/registry.ts` under the right chain and environment policy.
6. **Docs**: add a row to the venue table in `docs/ARCHITECTURE.md` §3.2 and note rate limits in the adapter header.
