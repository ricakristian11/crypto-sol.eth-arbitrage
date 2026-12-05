# @arb/llm

Claude pattern miner for dev/beta: one structured-outputs request per run over a numbers-only market
digest, returning candidate `PatternRule`s that core validates and backtests. The model never executes
anything. Prod never imports this package (the API gates it with a dynamic import; `llmAllowedFor(appEnv)`
is the only env-aware helper here). Paper trading only: no keys, no signing, no transactions.

## Models (allow-list, prices as of 2026-11, USD per MTok: input / output / cache read)

| id                  | tier   | price              | server fallback | notes                                                |
| ------------------- | ------ | ------------------ | --------------- | ---------------------------------------------------- |
| `claude-opus-5-5`   | opus   | 4 / 20 / 0.20      | yes             | default; effort set explicitly (default medium)      |
| `claude-sonnet-5-5` | sonnet | 2 / 10 / 0.10      | yes             | faster, cheaper                                      |
| `claude-haiku-5-5`  | haiku  | 0.10 / 0.50 / 0.01 | **no**          | cheapest; a refusal stays refused                    |
| `claude-fable-5-2`  | fable  | 8 / 40 / 0.20      | yes             | most capable, opt-in; 30-day data retention required |
| `claude-fable-5-1`  | fable  | 10 / 50 / 0.25     | yes             | previous generation; 30-day data retention required  |
| `claude-opus-5`     | opus   | 5 / 25 / 0.50      | yes             | previous generation                                  |
| `claude-sonnet-5`   | sonnet | 2 / 10 / 0.20      | no              | previous generation                                  |

Cache writes are billed at 1.25x input. `MODELS`, `DEFAULT_MODEL`, `isAllowedModel`, `getModel`.
`FALLBACK_ONLY_PRICING` holds price-only rows for models that can serve a server-side fallback without
being selectable (`claude-opus-4-8`: 5 / 25 / 0.50); `CONSERVATIVE_PRICING` (the highest known rate per
component) is charged for a serving model with no row at all.

## Request shape (`providers/anthropic.ts`)

`client.beta.messages.stream({ model, max_tokens: 16000, system: [{ type: 'text', text: SYSTEM_PROMPT,
cache_control: { type: 'ephemeral' } }], messages: [{ role: 'user', content: digestJson }],
output_config: { format: { type: 'json_schema', schema: LLM_OUTPUT_JSON_SCHEMA, parse }, effort },
betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' }, { signal, timeout })` read with
`finalMessage()`. `betas`/`fallbacks` are omitted for models without server fallback; `thinking` is
never sent (adaptive is the default everywhere, Fable rejects explicit configs). The format's `parse`
returns `null` instead of throwing, so `stop_reason` is checked before any content is read:
`refusal` → `{ refused: { category, explanation }, rules: [] }` (never thrown); `max_tokens` →
`TruncatedOutputError`; unparseable → `InvalidOutputError`, whose detail comes from a fixed vocabulary
(`describeIssues`: schema paths and labels, never parser or zod messages that quote model text). SDK
errors map most-specific-first to `ProviderError`
(`authentication | rate_limit | bad_request | timeout | connection | api | sdk`) with status, API error
type and request id only: never the key, headers or request body.

Timeouts and retries: the request is streamed, so there is no HTTP response timeout for a long
generation to hit. One deadline covers the whole run (`timeoutMs`, default `DEFAULT_TIMEOUT_MS` = 10
minutes); it aborts through the `signal`, which the SDK does not retry, and the SDK's own
time-to-response `timeout` is the deadline plus `SDK_TIMEOUT_MARGIN_MS` so that it never fires first.
SDK retries (`maxRetries`, default 2, with backoff) therefore only cover requests that failed before a
response arrived (429, 5xx, connection errors). A run abandoned at the deadline (kind `timeout`) or
broken after the stream opened is metered at the pre-call projection; a request refused up front is not.
`providers/anthropic.sdk.test.ts` runs the provider against the real SDK client with an injected `fetch`.

## Guardrails

- Output schema (`LlmOutputSchema`) is a closed, unrolled (depth ≤ 3, no `z.lazy`) subset the API accepts:
  no numeric/string constraints, `additionalProperties: false` everywhere. It is sent as
  `LLM_OUTPUT_JSON_SCHEMA` (zod's own JSON schema, minus `$schema`), which keeps `enum` for feature,
  operator and chain; the SDK's `zodOutputFormat` transform would move those into `description`
  (`schema.test.ts` asserts the keyword list and the enums).
- The response's envelope (`LlmEnvelopeSchema`: `{ patterns: unknown[], notes }`) is parsed first; then
  `validateProposals` checks every pattern on its own: structure with `LlmPatternSchema` (enums, closed
  objects, depth ≤ 3), semantics with core's `PatternRuleProposalSchema` + `normalizeRule` (bounds, ≤ 8
  conditions), scope (`validateProposals(output, digestChain)`: `chain` is the digest's chain or `any`,
  named venues exist on the digest's chain) and de-duplication. Any failure is one entry in
  `rejected: [{ index, reason }]` and the other rules survive; reasons never echo model text. Ids are
  assigned server-side.
- Stable system prompt built only from core constants (features, limits, venue registry); the user message
  is the digest validated by `MarketDigestSchema` (enums and numbers only, unknown keys stripped).
- `CostMeter`: budget checked before each call (projected worst case: prompt + `max_tokens` at list
  price) and spend recorded after (cache reads priced separately); resets at 00:00 UTC. A fallback-served
  response is metered from `usage.iterations`: every attempt at the rates of the model that ran it
  (`billedUsage`), not from the top-level `usage`, which covers the returned message only.
- `createMiner` enforces the allow-list on `overrides.model`, caps rules to `maxRulesPerRun`, allows one
  run in flight, and attaches `runId` (`run_` + FNV-1a of the digest) and the digest window to each result.

## Mock provider

`LLM_PROVIDER=mock` (`providers/mock.ts`): a pure function of the digest yields 2–3 schema-valid rules:
the pair with the highest mean mid spread (threshold = breakeven + spread std, fresh quote), the peak
UTC hour of positive-net observations, and, when a signal exists, a regression-confirmed rule. Zero cost,
no network; identical digests give identical rules.

## Environment variables (read by the API, not by this package)

`LLM_PROVIDER=anthropic|mock`, `LLM_MODEL` (allow-list), `LLM_EFFORT=low|medium|high`,
`LLM_DAILY_BUDGET_USD`, `ANTHROPIC_API_KEY` (anthropic provider only). Tests never touch the network;
`live.test.ts` runs one real call only with `LIVE_LLM=1` and `ANTHROPIC_API_KEY` set.
