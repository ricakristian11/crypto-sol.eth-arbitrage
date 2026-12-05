# LLM pattern miner

The miner lives in `packages/llm`. It is **enabled only in dev and beta** (`APP_ENV`): prod never imports the
package (`apps/api/src/runtime/orchestrator.ts` loads it with a dynamic import behind `config.llm.enabled`)
and the API refuses mining and model requests in prod with 403. Claude API usage rules for this repo: model
allow-list below, structured outputs, refusal handling, cost meter.

## What it does

1. `buildDigest()` (`packages/core/src/digest.ts`, validated by `MarketDigestSchema`) summarises the last window
   of history (up to 3 600 snapshots) per ordered venue pair: mid-spread and net-bps mean/std/max, fee hurdle
   (breakeven bps), positive-net counts, hour-of-day profile, paper-trade counts and the last 20 trades, and the
   current regression coefficients and OOS metrics. Numbers and enums only; raw ticks are never sent.
2. `miner.mine(digest, { model?, effort? })` (`packages/llm/src/miner.ts` → `providers/anthropic.ts`) sends one
   streamed request (`client.beta.messages.stream(params)` read with `finalMessage()`, so a long generation has
   no HTTP response timeout to run into) with:
   - a stable system prompt (`prompt.ts`, built only from in-repo constants: feature list, rule limits, venue
     registry; cached with `cache_control: { type: 'ephemeral' }`) describing the rule DSL and the closed feature list;
   - the digest as the user message (`buildUserMessage`, 6 significant digits);
   - `output_config: { format, effort }` where `format` is `{ type: 'json_schema', schema, parse }` (structured
     outputs): `schema` is `LLM_OUTPUT_JSON_SCHEMA`, zod's JSON schema of `LlmOutputSchema` with the feature,
     operator and chain `enum`s (the SDK's `zodOutputFormat` would move them into `description`), and `parse`
     reads the envelope `{ patterns, notes }` and returns `null` instead of throwing; adaptive thinking (no
     `thinking` block is sent; Fable rejects explicit configs);
   - `max_tokens: 16000`; `fallbacks: 'default'` with beta header `server-side-fallback-2026-07-01` only for
     models whose `supportsServerFallback` is true;
   - `stop_reason` checked before any content is read.
3. Each returned rule is validated on its own (`LlmPatternSchema`: closed objects, feature / operator / chain
   enums, depth ≤ 3; then core `PatternRuleProposalSchema` + `normalizeRule`: bounds, ≤ 8 conditions, ≤ 8 entries
   per `all`/`any`; `chain` must be the digest's chain or `any` and named venues must exist on the digest's
   chain, because a rule for the other chain could never match the chain it is stored under; de-duplication,
   server-assigned content-hash id). A failure,
   structural ones included, lands in `rejected[] { index, reason }` and the other rules are kept; valid rules
   beyond `maxRulesPerRun` (5) are `dropped`. The API (`runtime/patternRegistry.ts`) stores each rule, backtests
   it execution-aware on the chain's realised snapshots and re-scores every 30 ticks. Activation requires
   `n ≥ LLM_MIN_SAMPLES` and positive average net bps; manual deactivation sticks.

## Models (allow-list, dev/beta; `packages/llm/src/models.ts`, prices as of 2026-11, USD per MTok input / output / cache read)

| id                  | tier   | price              | server fallback | notes                                                                                                                                   |
| ------------------- | ------ | ------------------ | --------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `claude-opus-5-5`   | opus   | 4 / 20 / 0.20      | yes             | **default**; adaptive thinking, default effort `medium`, so the miner sets `LLM_EFFORT` (`high`) explicitly                             |
| `claude-sonnet-5-5` | sonnet | 2 / 10 / 0.10      | yes             | faster, cheaper                                                                                                                         |
| `claude-haiku-5-5`  | haiku  | 0.10 / 0.50 / 0.01 | **no**          | cheapest, good for frequent re-mining; prices for prompts ≤ 100K tokens; a refusal stays refused                                        |
| `claude-fable-5-2`  | fable  | 8 / 40 / 0.20      | yes             | most capable, opt-in; thinking always on; organisation with 30-day data retention required; no structured outputs in CMEK organisations |
| `claude-fable-5-1`  | fable  | 10 / 50 / 0.25     | yes             | previous generation, kept for comparison (Fable 5.2 is more capable and cheaper); same retention and CMEK constraints                   |
| `claude-opus-5`     | opus   | 5 / 25 / 0.50      | yes             | previous generation, kept for comparison                                                                                                |
| `claude-sonnet-5`   | sonnet | 2 / 10 / 0.20      | no              | previous generation, kept for comparison                                                                                                |

Cache writes are billed at 1.25× the input price. Keep the table in sync with the Anthropic pricing page and
`docs/agents/llm-pattern-miner.md`. The model is chosen at boot (`LLM_MODEL`), per session
(`PUT /api/models/selected`, dashboard picker) or per run (`POST /api/patterns/mine { model }`); anything
outside the allow-list is 400 `unknown_model`.

## Honest evaluation (why the bar is high)

A 2026 study of LLM-driven strategy discovery (Gençay, arXiv 2608.27734) found that under leakage-safe,
search-aware evaluation _none_ of the LLM-proposed strategies survived, while a planted look-ahead oracle
"survived" with an absurd Sharpe, i.e. leakage safety has to be structural. This project therefore:

- computes features and realised outcomes with no look-ahead by construction (tests enforce it);
- scores every candidate on realised outcomes with the same execution-aware `backtest()` as the regression;
- counts every candidate ever evaluated (`trialsEvaluated` in the mine response and the UI run summary) and
  shows it next to the survivors, so a lucky rule among many is not mistaken for an edge;
- keeps the regression model as the baseline the rules must beat on the same scorer.
  Expect most mined rules to be rejected. That is the system working.

## Guardrails

- The LLM never calls tools and never executes; it only returns rules. The system prompt never contains
  timestamps, ids or configuration (prompt caching and SECURITY §3.6).
- Feature names are a closed enum (`FEATURE_NAMES`), sent as `enum` in the output JSON schema and re-checked
  per rule after the response; unknown names fail validation; the schema has `additionalProperties: false`
  everywhere.
- `LLM_DAILY_BUDGET_USD` caps spend: the projected worst case (prompt + `max_tokens` at list price) is checked
  before the call (`BudgetExceededError` → 429 `budget_exceeded`) and the actual usage is recorded after,
  cache reads priced separately. With server-side fallbacks the top-level `usage` covers only the attempt that
  produced the returned message, so the meter sums `usage.iterations`: every attempt at the rates of the model
  that ran it (a declined attempt included, which keeps the figure an upper bound). `claude-opus-4-8` can serve
  a fallback without being selectable and has a price-only row (5 / 25 / 0.50); a serving model without any
  price row is charged at the highest known rates and logged at warn.
- `stop_reason === 'refusal'` → logged, returned as `refused { category, explanation }` / `refusal` text,
  shown in the dashboard refusal banner, no rules (never thrown); `max_tokens` → `TruncatedOutputError`;
  unparseable output → `InvalidOutputError` (both 502 `invalid_model_output`). The detail of the latter is
  `output is not valid JSON` or schema paths with fixed labels such as `notes: expected string`, never the
  parser's message, which would quote model text. SDK errors map most-specific-first to `ProviderError`
  (502 `provider_error`) carrying status, API error type and request id only, never the key.
- Timeouts and retries: one wall-clock deadline per run (`DEFAULT_TIMEOUT_MS`, 10 minutes, SDK retries
  included). The SDK retries, with backoff, only requests that failed before a response arrived (429, 5xx,
  connection errors; `DEFAULT_MAX_RETRIES` = 2); its own time-to-response limit is set beyond the deadline, so
  the deadline always fires first and aborts through an `AbortSignal`, which the SDK never retries. A
  generation that may already be paid for is therefore never re-sent. A run abandoned at the deadline
  (`ProviderError` kind `timeout`) or broken after the stream opened is metered at the pre-call projection
  (prompt + `max_tokens` at list price), because its real usage is never reported; a request refused before
  the stream opened is not metered.
- `usage.iterations` with a `fallback_message` entry marks the response `servedByFallback`; `model` then names
  the model that actually answered, and `usage` / `costUsd` in the mine response cover all attempts.
- One run in flight per process (`MinerBusyError` → 409); the mine route is rate-limited per IP (burst 2, one
  request per 30 s).
- `LLM_PROVIDER=mock` (`providers/mock.ts`) returns deterministic schema-valid rules from the digest (CI, e2e,
  keyless dev).

## Environment variables

`LLM_ENABLED` (derived from `APP_ENV` and `LLM_PROVIDER`, cannot be forced on in prod),
`LLM_PROVIDER=anthropic|mock|off`, `LLM_MODEL`, `LLM_EFFORT=low|medium|high`, `LLM_DAILY_BUDGET_USD`,
`LLM_MIN_SAMPLES`, `LLM_MINE_INTERVAL_MIN`, `ANTHROPIC_API_KEY`. Defaults and prod rules in
`docs/ENVIRONMENTS.md`; the package itself reads none of them (`createMiner` takes a config object).

## Tests

`packages/llm/src/{miner,prompt,schema,models,cost}.test.ts`, `providers/anthropic.test.ts` (fake client:
request shape field by field, refusal, `max_tokens`, invalid output, SDK error mapping, budget),
`providers/mock.test.ts`; `apps/api/src/routes/routes.test.ts` (mine, models, prod 403) and
`runtime/orchestrator.test.ts` (loader spy proves prod never imports the package). `live.test.ts` makes one real
call only with `LIVE_LLM=1` and `ANTHROPIC_API_KEY`.
