/**
 * Opt-in smoke test against the real Anthropic API. Runs one mining call only when both
 * `LIVE_LLM=1` and `ANTHROPIC_API_KEY` are set; CI and the sandbox skip it (no network in tests).
 * Model: `LLM_MODEL` or the default; effort `low` to keep the call cheap.
 */
import { PatternRuleSchema } from '@arb/core';
import { describe, expect, it } from 'vitest';
import { fixtureDigest } from './__fixtures__/digest.js';
import { createMiner } from './miner.js';
import { DEFAULT_MODEL, isAllowedModel } from './models.js';

const apiKey = process.env.ANTHROPIC_API_KEY;
const live = process.env.LIVE_LLM === '1' && typeof apiKey === 'string' && apiKey.length > 0;
const model = isAllowedModel(process.env.LLM_MODEL) ? process.env.LLM_MODEL : DEFAULT_MODEL;
/** The run's own deadline, kept below the test timeout so a slow call fails as a ProviderError. */
const LIVE_DEADLINE_MS = 240_000;

describe.skipIf(!live)('live mining (LIVE_LLM=1)', () => {
  it(
    'mines one digest with the real API and returns validated rules or a refusal',
    async () => {
      const miner = createMiner(
        { provider: 'anthropic', model, effort: 'low', dailyBudgetUsd: 2 },
        { timeoutMs: LIVE_DEADLINE_MS },
      );
      const result = await miner.mine(fixtureDigest());
      expect(result.runId).toMatch(/^run_[0-9a-f]{8}$/);
      expect(result.usage.inputTokens).toBeGreaterThan(0);
      expect(result.costUsd).toBeGreaterThan(0);
      expect(miner.spentTodayUsd()).toBe(result.costUsd);
      if (result.refused !== null) {
        expect(result.rules).toEqual([]);
        return;
      }
      expect(result.usage.outputTokens).toBeGreaterThan(0);
      for (const rule of result.rules) expect(PatternRuleSchema.safeParse(rule).success).toBe(true);
      expect(result.rules.length + result.rejected.length).toBeGreaterThanOrEqual(0);
      expect(typeof result.notes).toBe('string');
    },
    LIVE_DEADLINE_MS + 60_000,
  );
});
