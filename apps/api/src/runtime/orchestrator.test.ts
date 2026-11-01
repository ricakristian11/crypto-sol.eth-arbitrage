import { HealthWireSchema, ModelsWireSchema, PatternWireSchema } from '@arb/core';
import { createFakeClock } from '@arb/feeds';
import { describe, expect, it, vi } from 'vitest';
import { HttpError } from '../errors.js';
import { silentLogger } from '../logger.js';
import { MineResponseWireSchema } from './mineResponse.js';
import { Orchestrator, wireDataSource, type LlmLoader } from './orchestrator.js';
import { testConfig } from '../testing/testServer.js';

const PROD_ENV = {
  APP_ENV: 'prod',
  CORS_ORIGIN: 'https://arb.example.com',
  FEEDS: 'simulated',
  ALLOW_SIMULATED_IN_PROD: 'true',
};

function build(env: Record<string, string> = {}) {
  const config = testConfig(env);
  const clock = createFakeClock();
  const loadLlm = vi.fn<LlmLoader>(() => import('@arb/llm'));
  const orchestrator = new Orchestrator(config, {
    logger: silentLogger(),
    clock,
    loadLlm,
    random: () => 0.5,
  });
  return { config, clock, loadLlm, orchestrator };
}

describe('Orchestrator', () => {
  it('never loads @arb/llm in prod and refuses mining and model selection', async () => {
    const { orchestrator, loadLlm, config } = build(PROD_ENV);
    expect(config.llmEnabled).toBe(false);
    await orchestrator.start();
    try {
      expect(loadLlm).not.toHaveBeenCalled();
      expect(orchestrator.llmLoaded).toBe(false);
      expect(orchestrator.llmStatus()).toEqual({
        enabled: false,
        provider: 'off',
        selectedModel: null,
        allowedModels: [],
      });
      await expect(orchestrator.mine('solana')).rejects.toMatchObject({ statusCode: 403 });
      expect(() => orchestrator.models()).toThrow(HttpError);
      expect(() => orchestrator.selectModel('claude-haiku-5-5')).toThrow(HttpError);
      const health = orchestrator.health();
      expect(HealthWireSchema.parse(health)).toEqual(health);
      expect(health.env).toBe('prod');
      expect(health.chains.solana.source).toBe('simulated');
      expect(health.llm.enabled).toBe(false);
    } finally {
      await orchestrator.stop();
    }
    expect(loadLlm).not.toHaveBeenCalled();
  });

  it('loads the miner in dev through the injected loader and mines with the mock provider', async () => {
    const { orchestrator, loadLlm, clock, config } = build();
    await orchestrator.start();
    try {
      expect(loadLlm).toHaveBeenCalledTimes(1);
      expect(orchestrator.llmLoaded).toBe(true);
      expect(orchestrator.llmStatus().allowedModels).toContain('claude-opus-5-5');
      const models = orchestrator.models();
      expect(ModelsWireSchema.parse(models)).toEqual(models);
      expect(models.selected).toBe('claude-opus-5-5');
      expect(orchestrator.selectModel('claude-haiku-5-5').selected).toBe('claude-haiku-5-5');
      expect(() => orchestrator.selectModel('gpt-5')).toThrow(HttpError);

      for (let i = 0; i < 30; i += 1) clock.advance(config.tickIntervalMs);
      const res = await orchestrator.mine('solana');
      expect(MineResponseWireSchema.parse(res)).toEqual(res);
      expect(res.chain).toBe('solana');
      expect(res.provider).toBe('mock');
      expect(res.patterns.length).toBeGreaterThan(0);
      expect(res.costUsd).toBe(0);
      expect(res.trialsEvaluated).toBeGreaterThanOrEqual(res.patterns.length);
      for (const p of res.patterns) expect(PatternWireSchema.parse(p)).toEqual(p);
      expect(orchestrator.patterns.list('solana').length).toBe(res.patterns.length);
      expect(orchestrator.miningRuns).toBe(1);
    } finally {
      await orchestrator.stop();
    }
  });

  it('fails fast on a model outside the allow-list', async () => {
    const { orchestrator } = build({ LLM_MODEL: 'claude-opus-4' });
    await expect(orchestrator.start()).rejects.toThrow(/LLM_MODEL/);
    await orchestrator.stop();
  });

  it('runs both chains deterministically for a seed and switches the active chain as a view', async () => {
    const a = build({ SIM_SEED: '11' });
    const b = build({ SIM_SEED: '11' });
    await a.orchestrator.start();
    await b.orchestrator.start();
    try {
      for (const t of [a, b]) for (let i = 0; i < 5; i += 1) t.clock.advance(1_000);
      const qa = a.orchestrator.runtime('solana').quotes();
      const qb = b.orchestrator.runtime('solana').quotes();
      expect(qa.length).toBeGreaterThan(0);
      expect(qa).toEqual(qb);
      expect(a.orchestrator.runtime('ethereum').quotes().length).toBeGreaterThan(0);
      expect(a.orchestrator.runtime('solana').tickCount).toBe(6);

      const events: string[] = [];
      a.orchestrator.on('chain_changed', (e) => events.push(e.chain));
      expect(a.orchestrator.activeChain()).toBe('solana');
      expect(a.orchestrator.setActiveChain('ethereum')).toBe('ethereum');
      expect(a.orchestrator.setActiveChain('ethereum')).toBe('ethereum');
      expect(events).toEqual(['ethereum']);
      expect(a.orchestrator.runtime('solana').tickCount).toBe(6);
    } finally {
      await a.orchestrator.stop();
      await b.orchestrator.stop();
    }
  });

  it('runs periodic mining when LLM_MINE_INTERVAL_MIN > 0', async () => {
    const { orchestrator, clock } = build({ LLM_MINE_INTERVAL_MIN: '1' });
    await orchestrator.start();
    try {
      clock.advance(60_000);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(orchestrator.miningRuns).toBe(2);
      expect(orchestrator.patterns.list('solana').length).toBeGreaterThan(0);
      expect(orchestrator.patterns.list('ethereum').length).toBeGreaterThan(0);
    } finally {
      await orchestrator.stop();
    }
  });

  it('maps the replay data source onto the wire enum', () => {
    expect(wireDataSource('replay')).toBe('simulated');
    expect(wireDataSource('live')).toBe('live');
    expect(wireDataSource('down')).toBe('down');
  });
});
