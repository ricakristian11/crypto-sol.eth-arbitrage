import { canonicalJson, fnv1a32 } from '@arb/core';
import { describe, expect, it } from 'vitest';
import { fakeClient, output, pattern, reply } from './__fixtures__/anthropic.js';
import { fixtureDigest } from './__fixtures__/digest.js';
import {
  BudgetExceededError,
  InvalidDigestError,
  MinerBusyError,
  MinerConfigError,
  UnknownModelError,
} from './errors.js';
import * as llm from './index.js';
import { MinerConfigSchema, createMiner, digestRunId, llmAllowedFor } from './miner.js';
import { MODELS } from './models.js';
import type { Logger } from './types.js';

const digest = fixtureDigest();
const clock = (): number => Date.UTC(2026, 9, 31, 12);

describe('MinerConfigSchema', () => {
  it('applies defaults and rejects unknown models, providers and fields', () => {
    expect(MinerConfigSchema.parse({ provider: 'mock' })).toEqual({
      provider: 'mock',
      model: 'claude-opus-5-5',
      effort: 'high',
      dailyBudgetUsd: 5,
      maxRulesPerRun: 5,
    });
    expect(() => createMiner({ provider: 'openai' } as unknown as { provider: 'mock' })).toThrow(
      MinerConfigError,
    );
    expect(() =>
      createMiner({ provider: 'mock', model: 'claude-opus-4-8' as 'claude-opus-5' }),
    ).toThrow(/model/);
    expect(() => createMiner({ provider: 'mock', maxRulesPerRun: 0 })).toThrow(MinerConfigError);
    expect(() => createMiner({ provider: 'mock', dailyBudgetUsd: -1 })).toThrow(MinerConfigError);
    expect(() =>
      createMiner({ provider: 'mock', extra: true } as unknown as { provider: 'mock' }),
    ).toThrow(MinerConfigError);
  });
});

describe('createMiner', () => {
  it('runs the mock provider end to end and attaches the run id and digest window', async () => {
    const logs: [object, string | undefined][] = [];
    const logger: Logger = {
      debug: () => undefined,
      info: (obj, msg) => logs.push([obj, msg]),
      warn: (obj, msg) => logs.push([obj, msg]),
      error: (obj, msg) => logs.push([obj, msg]),
    };
    const miner = createMiner({ provider: 'mock', maxRulesPerRun: 2 }, { clock, logger });
    expect(miner.provider).toBe('mock');
    const result = await miner.mine(digest);
    expect(result.runId).toBe(digestRunId(digest));
    expect(result.runId).toBe(
      `run_${fnv1a32(canonicalJson(digest)).toString(16).padStart(8, '0')}`,
    );
    expect(result.window).toEqual({
      chain: 'solana',
      fromTs: digest.fromTs,
      toTs: digest.toTs,
      windowSamples: 600,
    });
    expect(result.ts).toBe(clock());
    expect(result.provider).toBe('mock');
    expect(result.requestedModel).toBe('claude-opus-5-5');
    expect(result.model).toBe('mock');
    expect(result.effort).toBe('high');
    expect(result.rules).toHaveLength(2);
    expect(result.dropped).toBe(1);
    expect(result.costUsd).toBe(0);
    expect(miner.spentTodayUsd()).toBe(0);
    expect(miner.remainingTodayUsd()).toBe(5);
    expect(logs.map(([, msg]) => msg)).toEqual([
      'llm mining run started',
      'llm mining run finished',
    ]);
    const finished = logs[1]?.[0] as Record<string, unknown>;
    expect(finished).toMatchObject({ runId: result.runId, rules: 2, dropped: 1, refused: false });
    for (const [obj] of logs) expect(JSON.stringify(obj)).not.toContain('Wide spread');
  });

  it('is deterministic per digest content and distinguishes different digests', async () => {
    const miner = createMiner({ provider: 'mock' });
    const a = await miner.mine(digest);
    const b = await miner.mine(structuredClone(digest));
    const c = await miner.mine(fixtureDigest({ minNetBps: 6 }));
    expect(a.runId).toBe(b.runId);
    expect(a.rules).toEqual(b.rules);
    expect(c.runId).not.toBe(a.runId);
  });

  it('enforces the allow-list on overrides and validates the digest', async () => {
    const miner = createMiner({ provider: 'mock' });
    await expect(miner.mine(digest, { model: 'claude-opus-4-8' })).rejects.toThrow(
      UnknownModelError,
    );
    await expect(miner.mine({ ...digest, chain: 'bitcoin' as 'solana' })).rejects.toThrow(
      InvalidDigestError,
    );
    const ok = await miner.mine(digest, { model: 'claude-haiku-5-5', effort: 'low' });
    expect(ok.requestedModel).toBe('claude-haiku-5-5');
    expect(ok.effort).toBe('low');
  });

  it('drives the anthropic provider with an injected client, caps rules and meters spend', async () => {
    const seven = Array.from({ length: 7 }, (_, i) =>
      pattern({ name: `Rule ${String(i)}`, minNetBps: i }),
    );
    const fake = fakeClient((params) =>
      reply(params, {
        output: output(seven),
        usage: { input_tokens: 1000, output_tokens: 1000, cache_read_input_tokens: 3000 },
      }),
    );
    const miner = createMiner(
      { provider: 'anthropic', model: 'claude-sonnet-5-5', effort: 'medium', dailyBudgetUsd: 1 },
      { client: fake.client, clock },
    );
    expect(miner.provider).toBe('anthropic');
    const result = await miner.mine(digest, { model: 'claude-haiku-5-5' });
    expect(fake.calls[0]?.model).toBe('claude-haiku-5-5');
    expect(fake.calls[0]?.output_config.effort).toBe('medium');
    expect(result.rules).toHaveLength(5);
    expect(result.dropped).toBe(2);
    expect(result.rules.map((r) => r.name)).toEqual([
      'Rule 0',
      'Rule 1',
      'Rule 2',
      'Rule 3',
      'Rule 4',
    ]);
    // haiku: 1000*0.1 + 1000*0.5 + 3000*0.01 = 100 + 500 + 30 = 630 micro-USD
    expect(result.costUsd).toBeCloseTo(0.00063, 12);
    expect(miner.spentTodayUsd()).toBeCloseTo(0.00063, 12);
    expect(miner.remainingTodayUsd()).toBeCloseTo(1 - 0.00063, 12);
    expect(result.model).toBe('claude-haiku-5-5');
    expect(result.window.chain).toBe('solana');
  });

  it('resumes the daily spend from initialSpend and reports each metered run through onSpend', async () => {
    const fake = fakeClient((params) =>
      reply(params, {
        output: output([pattern()]),
        usage: { input_tokens: 10_000, output_tokens: 10_000 },
      }),
    );
    const saved: llm.CostMeterState[] = [];
    const deps = {
      client: fake.client,
      clock,
      onSpend: (state: llm.CostMeterState) => saved.push(state),
    };
    // "before the restart": $4.90 of a $5 budget already spent the same UTC day
    const resumed = createMiner(
      { provider: 'anthropic', dailyBudgetUsd: 5 },
      { ...deps, initialSpend: { day: '2026-10-31', spentUsd: 4.9, calls: 12 } },
    );
    expect(resumed.spentTodayUsd()).toBe(4.9);
    expect(resumed.remainingTodayUsd()).toBeCloseTo(0.1, 10);
    await expect(resumed.mine(digest)).rejects.toThrow(BudgetExceededError);
    expect(fake.calls).toHaveLength(0);
    expect(saved).toEqual([]);

    // a state from yesterday is not carried over, and the run that follows is reported
    const fresh = createMiner(
      { provider: 'anthropic', dailyBudgetUsd: 5 },
      { ...deps, initialSpend: { day: '2026-10-30', spentUsd: 4.9, calls: 12 } },
    );
    expect(fresh.spentTodayUsd()).toBe(0);
    const result = await fresh.mine(digest);
    // opus 5.5: 10000*4 + 10000*20 = 240000 micro-USD
    expect(result.costUsd).toBeCloseTo(0.24, 10);
    expect(saved).toEqual([{ day: '2026-10-31', spentUsd: result.costUsd, calls: 1 }]);
  });

  it('allows one run in flight at a time', async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fake = fakeClient(async (params) => {
      await gate;
      return reply(params, { output: output([pattern()]) });
    });
    const miner = createMiner({ provider: 'anthropic' }, { client: fake.client });
    const first = miner.mine(digest);
    await expect(miner.mine(digest)).rejects.toThrow(MinerBusyError);
    release?.();
    await expect(first).resolves.toMatchObject({ dropped: 0 });
    await expect(miner.mine(digest)).resolves.toMatchObject({ runId: digestRunId(digest) });
  });

  it('lists the allow-list and gates environments', () => {
    const miner = createMiner({ provider: 'mock' });
    expect(miner.listModels()).toEqual(MODELS);
    expect(llmAllowedFor('dev')).toBe(true);
    expect(llmAllowedFor('beta')).toBe(true);
    expect(llmAllowedFor('prod')).toBe(false);
    expect(llmAllowedFor('')).toBe(false);
    expect(llmAllowedFor('production')).toBe(false);
  });

  it('exports the public surface from index.ts', () => {
    const names = Object.keys(llm).sort();
    for (const name of [
      'createMiner',
      'createAnthropicProvider',
      'createMockProvider',
      'createCostMeter',
      'buildSystemPrompt',
      'buildUserMessage',
      'LlmOutputSchema',
      'validateProposals',
      'MODELS',
      'DEFAULT_MODEL',
      'isAllowedModel',
      'getModel',
      'llmAllowedFor',
      'BudgetExceededError',
      'TruncatedOutputError',
      'InvalidOutputError',
      'ProviderError',
      'UnknownModelError',
      'MinerConfigSchema',
    ])
      expect(names).toContain(name);
    expect(llm.LLM_VERSION).toBe('0.1.0');
  });
});
