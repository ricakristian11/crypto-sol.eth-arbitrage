/**
 * Test harness: simulated feeds, mock LLM, fixed seed, fake clock, silent logger, no persistence.
 * Every test in this package builds its server through here, so nothing touches the network.
 */
import { createFakeClock, type FakeClock } from '@arb/feeds';
import type { FastifyInstance } from 'fastify';
import { vi } from 'vitest';
import { loadConfig, type AppConfig } from '../config.js';
import { silentLogger, type AppLogger } from '../logger.js';
import type { LlmLoader, Orchestrator } from '../runtime/orchestrator.js';
import { buildServer } from '../server.js';

export const TEST_ENV: Readonly<Record<string, string>> = {
  APP_ENV: 'dev',
  FEEDS: 'simulated',
  LLM_PROVIDER: 'mock',
  SIM_SEED: '7',
  HISTORY_DIR: '',
  PATTERNS_FILE: '',
  LOG_LEVEL: 'silent',
  TICK_INTERVAL_MS: '1000',
  CORS_ORIGIN: '*',
};

export interface TestServer {
  app: FastifyInstance;
  config: AppConfig;
  orchestrator: Orchestrator;
  clock: FakeClock;
  logger: AppLogger;
  loadLlm: LlmLoader & ReturnType<typeof vi.fn>;
  /** Advances the fake clock by `n` ticks (feeds and runtimes fire in order). */
  ticks: (n: number) => void;
  /** Listens on 127.0.0.1:0 and returns the base `ws://` URL. */
  listen: () => Promise<string>;
  close: () => Promise<void>;
}

export function testConfig(env: Record<string, string> = {}): AppConfig {
  return loadConfig({ ...TEST_ENV, ...env });
}

export interface TestServerOptions {
  /** Replaces the `@arb/llm` loader (e.g. to wrap the miner around a slow provider). */
  loadLlm?: LlmLoader;
}

export async function createTestServer(
  env: Record<string, string> = {},
  options: TestServerOptions = {},
): Promise<TestServer> {
  const config = testConfig(env);
  const clock = createFakeClock();
  const logger = silentLogger();
  const loadLlm = vi.fn<LlmLoader>(options.loadLlm ?? (() => import('@arb/llm')));
  const app = await buildServer(config, { logger, clock, loadLlm, random: () => 0.5 });
  await app.ready();
  return {
    app,
    config,
    orchestrator: app.orchestrator,
    clock,
    logger,
    loadLlm,
    ticks: (n) => {
      for (let i = 0; i < n; i += 1) clock.advance(config.tickIntervalMs);
    },
    listen: async () => {
      await app.listen({ port: 0, host: '127.0.0.1' });
      const address = app.server.address();
      if (address === null || typeof address === 'string') throw new Error('no address');
      return `ws://127.0.0.1:${String(address.port)}`;
    },
    close: () => app.close(),
  };
}
