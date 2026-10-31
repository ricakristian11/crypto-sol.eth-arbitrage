# Playbook: LLM pattern miner

Files: `packages/llm/src/{models.ts,prompt.ts,schema.ts,miner.ts,cost.ts,mock.ts}`.

* **Model allow-list** (`models.ts`): id, display name, input/output price per MTok, `default` flag. Keep the
  table in sync with `docs/LLM_PATTERNS.md`. Default is `claude-opus-5-5`.
* **Prompt** (`prompt.ts`): the system prompt is stable (cacheable); the digest is the only volatile part.
  Never put timestamps or ids in the system prompt (breaks prompt caching).
* **Schema** (`schema.ts`): zod schema for the response; it must stay a strict subset of `PatternRule` in core.
  Depth of `when` ≤ 3, ≤ 8 conditions, feature names from the closed enum, numeric bounds on every field.
* **Call** (`miner.ts`): one request per mining run; `output_config.format` from the zod schema; adaptive
  thinking; `fallbacks: "default"` + its beta header; check `stop_reason` (`refusal`, `max_tokens`) before
  reading content; typed SDK error classes most-specific-first; usage → `cost.ts` → daily budget.
* **Backtest gate** lives in core (`backtest.ts`); the miner only *proposes*. Activation thresholds are config.
* **Mock provider** (`mock.ts`): must produce schema-valid rules so e2e tests and keyless dev work.
* Tests: inject a fake client; cover refusal, max_tokens, invalid JSON, over-budget, prod-disabled.
