# Playbook: add a feature or change the signal

1. Add the name to `FEATURE_NAMES` in `packages/core/src/features/names.ts` (closed set: the LLM may only
   reference these; `FeatureVector` and the zod `FeatureNameSchema` in `wire.ts` derive from it).
2. Compute it in `computeFeatures()` (`packages/core/src/features/compute.ts`) from the rolling `History` only
   (no look-ahead: a feature at time t may use samples ≤ t). Add a case to `features/compute.test.ts` with a
   hand-computed expectation.
3. Describe it in `FEATURE_DESCRIPTIONS` (`packages/core/src/features/describe.ts`; the typed record fails to
   compile without the new entry). The line reaches the LLM system prompt through `describeFeatureLines()`
   (`packages/llm/src/prompt.ts`), so the model knows the unit and meaning. Add a label to `FEATURE_LABELS` in
   `apps/web/src/lib/rulePretty.ts` for the dashboard.
4. Regression: `REGRESSION_FEATURES` standardises every feature automatically. If the feature must not be a model
   input (cyclic or wrapping values such as `hour_utc`, the model's own output), list it in `REGRESSION_EXCLUDED`
   (`names.ts`); rules can still reference it. Re-run `pnpm backtest -- --write-docs` and commit the
   refreshed `docs/VALIDATION.md`.
5. Update `docs/ARCHITECTURE.md` §3.6 and the fixtures that carry full feature vectors
   (`packages/core/src/__fixtures__/market.ts`, `apps/web/src/__fixtures__/wire.ts`,
   `packages/llm/src/__fixtures__/digest.ts`).
