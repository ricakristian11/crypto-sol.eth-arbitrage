import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createFakeClock, type Logger } from '@arb/feeds';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { silentLogger } from '../logger.js';
import {
  ANTHROPIC_ENV,
  FAKE_ANTHROPIC_KEY,
  fakeAnthropic,
  fakeMessage,
  llmLoaderWithClient,
} from '../testing/fakeAnthropic.js';
import { testConfig } from '../testing/testServer.js';
import {
  LLM_SPEND_FILE_NAME,
  LlmSpendSchema,
  createLlmSpendStore,
  llmSpendFile,
} from './llmSpendStore.js';
import { Orchestrator } from './orchestrator.js';

const DAY_MS = 86_400_000;
/** 2026-12-05T10:00:00Z */
const START = Date.UTC(2026, 11, 5, 10);

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'arb-llm-spend-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function recordingLogger(): { logger: Logger; errors: object[] } {
  const errors: object[] = [];
  return {
    errors,
    logger: {
      debug: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: (obj) => errors.push(obj),
    },
  };
}

describe('llmSpendFile', () => {
  it('sits next to PATTERNS_FILE inside DATA_DIR and is off without it', () => {
    expect(llmSpendFile(path.join(dir, 'patterns.json'), dir)).toBe(
      path.join(dir, LLM_SPEND_FILE_NAME),
    );
    expect(llmSpendFile(path.join(dir, 'state', 'p.json'), dir)).toBe(
      path.join(dir, 'state', LLM_SPEND_FILE_NAME),
    );
    expect(llmSpendFile(null, dir)).toBeNull();
    // never outside the data root, whatever the patterns path looks like
    expect(llmSpendFile(dir, dir)).toBeNull();
    expect(llmSpendFile(path.join(path.dirname(dir), 'elsewhere', 'p.json'), dir)).toBeNull();
  });
});

describe('createLlmSpendStore', () => {
  it('round-trips the state through an atomic write and leaves no temp file behind', () => {
    const file = path.join(dir, 'nested', LLM_SPEND_FILE_NAME);
    const { logger, errors } = recordingLogger();
    const store = createLlmSpendStore(file, logger);
    expect(store.load()).toBeUndefined();
    const state = { day: '2026-12-05', spentUsd: 4.9, calls: 12 };
    store.save(state);
    store.save({ ...state, spentUsd: 4.95, calls: 13 });
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
      day: '2026-12-05',
      spentUsd: 4.95,
      calls: 13,
    });
    expect(readdirSync(path.dirname(file))).toEqual([LLM_SPEND_FILE_NAME]);
    expect(createLlmSpendStore(file, logger).load()).toEqual({
      ...state,
      spentUsd: 4.95,
      calls: 13,
    });
    expect(errors).toEqual([]);
  });

  it('ignores a file that is corrupt, fails validation or is too large, and says so', () => {
    const file = path.join(dir, LLM_SPEND_FILE_NAME);
    const bad = [
      '{"day": "2026-12-05", "spentUsd": ',
      JSON.stringify({ day: '2026-12-05', spentUsd: -3, calls: 1 }),
      JSON.stringify({ day: 'today', spentUsd: 1, calls: 1 }),
      JSON.stringify({ day: '2026-12-05', spentUsd: 1, calls: 1, extra: true }),
      JSON.stringify({ day: '2026-12-05', spentUsd: 1, calls: 1, pad: 'x'.repeat(5000) }),
      '[]',
    ];
    for (const text of bad) {
      writeFileSync(file, text);
      const { logger, errors } = recordingLogger();
      expect(createLlmSpendStore(file, logger).load()).toBeUndefined();
      expect(errors).toHaveLength(1);
    }
    expect(LlmSpendSchema.safeParse({ day: '2026-12-05', spentUsd: 0, calls: 0 }).success).toBe(
      true,
    );
  });

  it('logs a failed write instead of throwing into the mining run', () => {
    const blocker = path.join(dir, 'not-a-directory');
    writeFileSync(blocker, 'x');
    const { logger, errors } = recordingLogger();
    const store = createLlmSpendStore(path.join(blocker, LLM_SPEND_FILE_NAME), logger);
    expect(() => {
      store.save({ day: '2026-12-05', spentUsd: 1, calls: 1 });
    }).not.toThrow();
    expect(errors).toHaveLength(1);
  });
});

describe('daily LLM spend across restarts', () => {
  // opus 5.5: 10000 * $4 + 10000 * $20 per MTok = $0.24 per run
  const RUN_USD = 0.24;

  async function runOnce(
    now: number,
    env: Record<string, string>,
  ): Promise<{ spentTodayUsd: number; remainingTodayUsd: number }> {
    const fake = fakeAnthropic((params) =>
      fakeMessage(params, {
        text: JSON.stringify({ patterns: [], notes: 'nothing defensible' }),
        inputTokens: 10_000,
        outputTokens: 10_000,
      }),
    );
    const config = testConfig({ ...ANTHROPIC_ENV, LLM_DAILY_BUDGET_USD: '1', ...env });
    const orchestrator = new Orchestrator(config, {
      logger: silentLogger(),
      clock: createFakeClock(now),
      loadLlm: llmLoaderWithClient(fake.client),
      random: () => 0.5,
    });
    await orchestrator.start();
    try {
      const res = await orchestrator.mine('solana');
      expect(res.costUsd).toBeCloseTo(RUN_USD, 10);
      return { spentTodayUsd: res.spentTodayUsd, remainingTodayUsd: res.remainingTodayUsd };
    } finally {
      await orchestrator.stop();
    }
  }

  it('a new process resumes the spend of the same UTC day and starts over the next day', async () => {
    const env = { DATA_DIR: dir, PATTERNS_FILE: path.join(dir, 'patterns.json') };
    const file = path.join(dir, LLM_SPEND_FILE_NAME);

    const first = await runOnce(START, env);
    expect(first.spentTodayUsd).toBeCloseTo(RUN_USD, 10);
    const stored: unknown = JSON.parse(readFileSync(file, 'utf8'));
    expect(stored).toEqual({ day: '2026-12-05', spentUsd: first.spentTodayUsd, calls: 1 });
    expect(readFileSync(file, 'utf8')).not.toContain(FAKE_ANTHROPIC_KEY);

    // "redeploy" five minutes later: the budget already spent is still spent
    const second = await runOnce(START + 5 * 60_000, env);
    expect(second.spentTodayUsd).toBeCloseTo(2 * RUN_USD, 10);
    expect(second.remainingTodayUsd).toBeCloseTo(1 - 2 * RUN_USD, 10);

    // the next UTC day starts from zero although the file still holds yesterday's state
    const nextDay = await runOnce(START + DAY_MS, env);
    expect(nextDay.spentTodayUsd).toBeCloseTo(RUN_USD, 10);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ day: '2026-12-06', calls: 1 });
  });

  it('keeps the spend in memory only when PATTERNS_FILE is empty', async () => {
    const env = { DATA_DIR: dir, PATTERNS_FILE: '' };
    const first = await runOnce(START, env);
    const second = await runOnce(START + 60_000, env);
    expect(first.spentTodayUsd).toBeCloseTo(RUN_USD, 10);
    expect(second.spentTodayUsd).toBeCloseTo(RUN_USD, 10);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('starts from zero when the stored file is unusable', async () => {
    const env = { DATA_DIR: dir, PATTERNS_FILE: path.join(dir, 'patterns.json') };
    writeFileSync(path.join(dir, LLM_SPEND_FILE_NAME), '{"day":"2026-12-05","spentUsd":"lots"}');
    const res = await runOnce(START, env);
    expect(res.spentTodayUsd).toBeCloseTo(RUN_USD, 10);
  });
});
