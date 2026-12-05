# Playbook: LLM pattern miner

Files: `packages/llm/src/{models.ts,prompt.ts,schema.ts,miner.ts,cost.ts,types.ts,errors.ts}`,
`packages/llm/src/providers/{anthropic.ts,mock.ts}`; the rule DSL itself is core
(`packages/core/src/rules/{schema,evaluate,normalize}.ts`) and activation is the API
(`apps/api/src/runtime/patternRegistry.ts`).

- **Model allow-list** (`models.ts`): `MODEL_IDS` and `MODELS` with `id`, `label`, `tier`, input / output / cache-read
  USD per MTok, `supportsServerFallback`, `notes`, `asOf` (`PRICING_AS_OF`); `DEFAULT_MODEL` is `claude-opus-5-5`.
  Keep the table in sync with `docs/LLM_PATTERNS.md` and `packages/llm/README.md`; `models.test.ts` checks the
  invariants.
- **Prompt** (`prompt.ts`): `SYSTEM_PROMPT` is built only from in-repo constants (feature descriptions, `RULE_LIMITS`,
  `RULE_BOUNDS`, venue registry) so it is byte-identical across runs and cacheable. Never put timestamps, ids or
  configuration in it. `buildUserMessage(digest)` is the only volatile part; `parseDigest` validates the digest.
- **Schema** (`schema.ts`): `LlmOutputSchema` for `output_config.format`, a closed, unrolled (depth ≤ 3) subset
  of the core rule schema with `additionalProperties: false`, sent as `LLM_OUTPUT_JSON_SCHEMA` (keeps `enum`).
  The response is parsed as an envelope; `validateProposals(output, digestChain)` then checks each pattern on
  its own with `LlmPatternSchema` and core `PatternRuleProposalSchema` + `normalizeRule` (depth ≤ 3, ≤ 8
  conditions, ≤ 8 branching, feature enum, numeric bounds, chain = digest chain or `any`, venue ids of that
  chain). Changing a rule field means changing core first (`rules/schema.ts`, `RULE_LIMITS`), then
  `schema.ts`, `prompt.ts` (`RULE_BOUNDS`, kept in sync by `prompt.test.ts`), `apps/web/src/lib/rulePretty.ts`.
- **Call** (`providers/anthropic.ts`): `buildRequestParams` is the exact request, streamed with
  `client.beta.messages.stream` and read with `finalMessage()`: `max_tokens` 16 000, cached system prompt,
  `output_config: { format, effort }`, `fallbacks: 'default'` + its beta header only when
  `supportsServerFallback`; one deadline per run through an `AbortSignal` (never a blind retry of a started
  generation); check `stop_reason` (`refusal`, `max_tokens`) before reading content; typed SDK error classes
  most-specific-first in `mapSdkError`; usage (`usage.iterations` when present) → `cost.ts` → daily budget.
  `miner.ts` (`createMiner`) owns the allow-list check on overrides, the single in-flight run, `maxRulesPerRun`,
  `runId` and the digest window.
- **Backtest gate** lives in core (`backtest.ts`); the miner only _proposes_. The API scores and activates
  (`meetsActivationBar`: `n ≥ LLM_MIN_SAMPLES` and `avgNetBps > 0`), persists to `PATTERNS_FILE`, and maps
  errors to HTTP codes in `apps/api/src/runtime/orchestrator.ts` (`mapLlmError`).
- **Mock provider** (`providers/mock.ts`): must produce schema-valid rules from the digest so e2e tests and keyless
  dev work; it must stay deterministic for a given digest.
- Tests: inject a fake client (`AnthropicStreamClient`) or provider; cover the request shape, refusal, `max_tokens`,
  invalid output, over-budget, busy, unknown model (`providers/anthropic.test.ts`, `miner.test.ts`) and
  prod-disabled (`apps/api/src/routes/routes.test.ts`, `runtime/orchestrator.test.ts`).
