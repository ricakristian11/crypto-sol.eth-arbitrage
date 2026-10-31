# ADR-0003: Quote everything in USD-equivalent; treat USDC/USDT/USD as a configurable basis

**Status**: accepted · **Date**: 2026-10-31

## Context
DEX venues quote SOL/USDC and ETH/USDC; CEX venues quote against USDT or USD. These are not identical assets.

## Decision
All venue prices are normalised to "USD-equivalent per 1 base". A per-quote-asset basis adjustment
(`stableBasisBps`, default 0) can be set in config, and the UI labels the quote asset of every venue.
DEX→DEX opportunities on the same chain are flagged *atomic*; DEX↔CEX opportunities are flagged
*inventory-based* and carry a configurable rebalancing cost in bps.

## Consequences
Simple, honest numbers with the caveat visible; the depeg risk is modelled as a parameter, not ignored.
