# ADR-0004: The LLM proposes rules in a closed DSL; a deterministic backtest decides

**Status**: accepted · **Date**: 2026-10-31

## Context

We want an LLM to "find the best trading patterns" without letting a language model trade, hallucinate
features, or produce unreviewable code.

## Decision

Claude receives a compact market digest and must answer with structured output conforming to a zod schema
for `PatternRule`: boolean expressions over a **closed enum of features** with numeric thresholds, plus
sizing limits. Rules are validated, depth/size capped, backtested on recorded history with the same routine
used to score the regression model, and only activated when out-of-sample results clear thresholds.
Prod never loads the LLM package; it runs the ridge-regression gate only.

## Consequences

- Auditable: every active rule is a few lines of JSON with a score next to it.
- Comparable: regression and rules are scored by the same backtest.
- Cheap and safe: one request per mining run, prompt caching on the stable system prompt, a daily USD budget,
  and a mock provider for CI.
