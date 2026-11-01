# ADR-0003: Quote everything in USD-equivalent; treat USDC/USDT/USD as a configurable basis

**Status**: accepted · **Date**: 2026-10-31

## Context

DEX venues quote SOL/USDC and ETH/USDC; CEX venues quote against USDT or USD. These are not identical assets.

## Decision

All venue prices are normalised to "USD-equivalent per 1 base". A basis adjustment for USDT-quoted venues
(`cex.usdtBasisBps` in `FeedsConfigSchema`, `packages/feeds/src/registry.ts`, default 0) can be set in the feeds
config, every venue carries its `quoteAsset` (`packages/core/src/venues.ts`) and the UI labels it.
DEX→DEX opportunities on the same chain are flagged _atomic_; any opportunity with a CEX leg is flagged
_inventory-based_ and carries a rebalancing cost in bps (`rebalanceCostBps`, default 2,
`packages/core/src/paper/config.ts`).

## Consequences

Simple, honest numbers with the caveat visible; the depeg risk is modelled as a parameter, not ignored.
