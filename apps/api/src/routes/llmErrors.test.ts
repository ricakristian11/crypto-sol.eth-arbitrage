/**
 * POST /api/patterns/mine with LLM_PROVIDER=anthropic: the real @arb/llm provider, cost meter and
 * error classes run against a fake Anthropic client (no network, no key leaves the process). Covers
 * the documented error codes (ARCHITECTURE §6) and the persistence of the daily spend.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MineResponseWireSchema } from '@arb/core';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ANTHROPIC_ENV,
  FAKE_ANTHROPIC_KEY,
  fakeAnthropic,
  fakeMessage,
  llmLoaderWithClient,
  type FakeAnthropicHandler,
} from '../testing/fakeAnthropic.js';
import { createTestServer, type TestServer } from '../testing/testServer.js';

interface ErrorBody {
  error: { code: string; message: string };
}

const MARKER = 'IGNORE-PREVIOUS-INSTRUCTIONS-marker';

const VALID_OUTPUT = JSON.stringify({
  patterns: [
    {
      name: 'Raydium to Orca wide spread',
      hypothesis: 'raydium->orca showed a 21.5 bps mean spread against a 15 bps hurdle',
      chain: 'solana',
      buyVenue: 'raydium',
      sellVenue: 'orca',
      when: { all: [{ feature: 'spread_bps', op: '>=', value: 18 }] },
      minNetBps: 5,
      maxNotionalUsd: 1000,
      expectedEdgeBps: 4,
      confidence: 0.55,
    },
  ],
  notes: 'one pair cleared the hurdle',
});

const servers: TestServer[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function start(
  handler: FakeAnthropicHandler,
  env: Record<string, string> = {},
): Promise<{ server: TestServer; calls: number }> {
  const fake = fakeAnthropic(handler);
  const server = await createTestServer(
    { ...ANTHROPIC_ENV, ...env },
    { loadLlm: llmLoaderWithClient(fake.client) },
  );
  servers.push(server);
  server.ticks(30);
  return {
    server,
    get calls() {
      return fake.calls.length;
    },
  };
}

const mine = (server: TestServer) =>
  server.app.inject({ method: 'POST', url: '/api/patterns/mine', payload: {} });

describe('POST /api/patterns/mine with the anthropic provider', () => {
  it('returns the run with its metered cost, and never the key', async () => {
    const ctx = await start((params) => fakeMessage(params, { text: VALID_OUTPUT }));
    const res = await mine(ctx.server);
    expect(res.statusCode).toBe(200);
    const body = MineResponseWireSchema.parse(res.json());
    expect(body.provider).toBe('anthropic');
    expect(body.patterns).toHaveLength(1);
    expect(body.costUsd).toBeGreaterThan(0);
    expect(body.spentTodayUsd).toBeCloseTo(body.costUsd, 12);
    expect(body.remainingTodayUsd).toBeCloseTo(5 - body.costUsd, 9);
    expect(res.body).not.toContain(FAKE_ANTHROPIC_KEY);
    expect(ctx.calls).toBe(1);
  });

  it('429 budget_exceeded before any request is sent', async () => {
    const ctx = await start((params) => fakeMessage(params, { text: VALID_OUTPUT }), {
      LLM_DAILY_BUDGET_USD: '0',
    });
    const res = await mine(ctx.server);
    expect(res.statusCode).toBe(429);
    expect(res.json<ErrorBody>().error.code).toBe('budget_exceeded');
    expect(ctx.calls).toBe(0);
  });

  it('409 mining_in_progress while a run is in flight', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const ctx = await start(async (params) => {
      await gate;
      return fakeMessage(params, { text: VALID_OUTPUT });
    });
    const first = mine(ctx.server);
    await new Promise((resolve) => setImmediate(resolve));
    const second = await mine(ctx.server);
    expect(second.statusCode).toBe(409);
    expect(second.json<ErrorBody>().error.code).toBe('mining_in_progress');
    release();
    expect((await first).statusCode).toBe(200);
    expect(ctx.calls).toBe(1);
  });

  it('502 provider_error when the SDK call fails, without the key or a stack', async () => {
    const ctx = await start(() => {
      throw new Error(`socket hang up (key ${FAKE_ANTHROPIC_KEY})`);
    });
    const res = await mine(ctx.server);
    expect(res.statusCode).toBe(502);
    expect(res.json<ErrorBody>().error.code).toBe('provider_error');
    expect(res.body).not.toContain(FAKE_ANTHROPIC_KEY);
    expect(res.body).not.toMatch(/\bat .+\.(ts|js):\d+/);
  });

  it('502 invalid_model_output for unparsable output, without echoing the model text', async () => {
    const ctx = await start((params) =>
      fakeMessage(params, { text: `${MARKER} this is not JSON` }),
    );
    const res = await mine(ctx.server);
    expect(res.statusCode).toBe(502);
    expect(res.json<ErrorBody>().error.code).toBe('invalid_model_output');
    expect(res.body).not.toContain(MARKER);
  });

  it('surfaces a refusal as a successful run with no patterns', async () => {
    const ctx = await start((params) =>
      fakeMessage(params, {
        stopReason: 'refusal',
        stopDetails: { category: 'policy', explanation: 'declined' },
      }),
    );
    const res = await mine(ctx.server);
    expect(res.statusCode).toBe(200);
    const body = MineResponseWireSchema.parse(res.json());
    expect(body.patterns).toEqual([]);
    expect(body.refused).toEqual({ category: 'policy', explanation: 'declined' });
    expect(body.refusal).toContain('declined');
  });

  it('keeps the daily spend across a restart, so a new process cannot spend the budget again', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'arb-spend-'));
    dirs.push(dir);
    const env = { DATA_DIR: dir, PATTERNS_FILE: path.join(dir, 'patterns.json') };
    const handler: FakeAnthropicHandler = (params) => fakeMessage(params, { text: VALID_OUTPUT });

    const before = await start(handler, env);
    const first = MineResponseWireSchema.parse((await mine(before.server)).json());
    expect(first.spentTodayUsd).toBeGreaterThan(0);
    const stored = JSON.parse(readFileSync(path.join(dir, 'llm-spend.json'), 'utf8')) as {
      spentUsd: number;
      calls: number;
    };
    expect(stored.spentUsd).toBeCloseTo(first.spentTodayUsd, 12);
    expect(stored.calls).toBe(1);
    await before.server.close();
    servers.splice(servers.indexOf(before.server), 1);

    const after = await start(handler, env);
    const second = MineResponseWireSchema.parse((await mine(after.server)).json());
    // Without persistence the new process would report only its own run.
    expect(second.spentTodayUsd).toBeCloseTo(first.spentTodayUsd + second.costUsd, 12);
    expect(second.remainingTodayUsd).toBeCloseTo(5 - second.spentTodayUsd, 9);
  });
});
