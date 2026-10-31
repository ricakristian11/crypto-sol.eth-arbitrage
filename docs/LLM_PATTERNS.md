# LLM pattern miner

The miner lives in `packages/llm`. It is **enabled only in dev and beta** (`APP_ENV`), and the API refuses
mining requests in prod with 403.

## What it does
1. `buildDigest()` (core) summarises the last window of history per venue pair: spread mean/std/max, fee
   hurdle (breakeven bps), hour-of-day profile, number and outcome of opportunities, recent paper trades,
   and the current regression coefficients. Raw ticks are never sent.
2. `mine({ model, digest })` sends one request to Claude with:
   * a stable system prompt (cached with `cache_control`) describing the rule DSL and the closed feature list;
   * the digest as the user message;
   * `output_config.format` built from the zod schema (structured outputs), adaptive thinking,
     `fallbacks: "default"` with beta header `server-side-fallback-2026-07-01`;
   * `max_tokens` large enough for K rules; `stop_reason` checked before reading content.
3. Each returned rule is validated (zod), capped (depth ≤ 3, ≤ 8 conditions), backtested, and stored with its
   score. Activation requires `n ≥ LLM_MIN_SAMPLES` and positive out-of-sample average net bps.

## Models (allow-list, dev/beta)
| id | role | notes |
|---|---|---|
| `claude-opus-5-5` | default | best quality per task; adaptive thinking, default effort `medium` → we set `high` |
| `claude-sonnet-5-5` | fast/cheaper | |
| `claude-haiku-5-5` | cheapest | good for frequent re-mining |
| `claude-fable-5-1` | most capable | opt-in; thinking always on; 30-day data retention required |
| `claude-opus-5`, `claude-sonnet-5` | previous generation | kept for comparison |
Pricing for the cost meter is in `packages/llm/src/models.ts` (keep in sync with the Anthropic pricing page).

## Honest evaluation (why the bar is high)
A 2026 study of LLM-driven strategy discovery (Gençay, arXiv 2608.27734) found that under leakage-safe,
search-aware evaluation *none* of the LLM-proposed strategies survived, while a planted look-ahead oracle
"survived" with an absurd Sharpe, i.e. leakage safety has to be structural. This project therefore:
* computes features and realised outcomes with no look-ahead by construction (tests enforce it);
* scores every candidate out-of-sample on data the model never saw in its digest window;
* counts every candidate ever evaluated (`trialsEvaluated`) and shows it next to the survivors, so a lucky
  rule among many is not mistaken for an edge;
* keeps the regression model as the baseline the rules must beat on the same scorer.
Expect most mined rules to be rejected. That is the system working.

## Guardrails
* The LLM never calls tools and never executes; it only returns rules.
* Feature names are a closed enum; unknown names fail validation.
* `LLM_DAILY_BUDGET_USD` caps spend; usage is metered per request from `response.usage`.
* `stop_reason === 'refusal'` → logged, surfaced in the UI, no rules; `max_tokens` → treated as failure.
* `LLM_PROVIDER=mock` returns deterministic schema-valid rules (CI, e2e, keyless dev).

## Environment variables
`LLM_ENABLED` (derived from `APP_ENV`, cannot be forced on in prod), `LLM_PROVIDER=anthropic|mock`,
`LLM_MODEL`, `LLM_EFFORT=low|medium|high`, `LLM_DAILY_BUDGET_USD`, `LLM_MIN_SAMPLES`, `ANTHROPIC_API_KEY`.
