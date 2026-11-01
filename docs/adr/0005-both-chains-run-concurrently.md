# ADR-0005: Both chains run concurrently; "switching" selects the view

**Status**: accepted · **Date**: 2026-10-31

## Decision

The orchestrator (`apps/api/src/runtime/orchestrator.ts`) runs an independent `ChainRuntime` for Solana and for
Ethereum, each with its own `FeedManager`, history, regression signal and paper ledger. The API's active chain
(`GET`/`PUT /api/chain`) is only the default for `?chain=`-less queries and for WebSocket clients that send
`hello` without a chain; the dashboard sends `{ type: 'hello', chain }` and the hub broadcasts each chain's
stream only to the clients viewing it.

## Consequences

Switching is instant and testable; a feed outage on one chain never affects the other; paper balances and
metrics are per chain.
