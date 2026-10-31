# Playbook: add a feature or change the signal

1. Add the name to the `FeatureName` enum in `packages/core/src/features/names.ts` (closed set: the LLM may only
   reference these).
2. Compute it in `computeFeatures()` from the rolling history only (no look-ahead: a feature at time t may use
   samples ≤ t). Add a unit test with a hand-computed expectation.
3. Regression: features are standardised automatically. If the feature should be excluded from the model, list
   it in `REGRESSION_EXCLUDED`. Re-run `pnpm backtest` and refresh `docs/VALIDATION.md`.
4. LLM: the feature appears in the market digest automatically via `describeFeatures()`; add a one-line
   description there so the model knows what it means.
5. Update `docs/ARCHITECTURE.md` §3.6.
