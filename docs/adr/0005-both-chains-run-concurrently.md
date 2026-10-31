# ADR-0005: Both chains run concurrently; "switching" selects the view

**Status**: accepted · **Date**: 2026-10-31

## Decision
The orchestrator runs an independent `ChainRuntime` for Solana and for Ethereum. The API's active chain is a
default for queries and the dashboard's selected chain filters the WebSocket stream client-side.

## Consequences
Switching is instant and testable; a feed outage on one chain never affects the other; paper balances and
metrics are per chain.
