# ADR-0002: Paper trading only; no signer exists in the codebase

**Status**: accepted · **Date**: 2026-10-31

## Decision

The system never holds keys, signs, or broadcasts. The paper engine simulates execution (latency,
re-pricing, fill failure, reverts) against real or simulated quotes. There is deliberately no `Signer`
abstraction, so "accidentally going live" is impossible without new code.

## Consequences

- Safety and reviewability: a reader can verify in minutes that nothing can move funds.
- Realism is achieved by modelling costs and adverse selection rather than by executing. The validation
  report (`docs/VALIDATION.md`) documents the resulting success rate and the assumptions behind it.
