/**
 * GET /api/health reflects tick-loop liveness (ARCHITECTURE §6): 200 while every chain keeps
 * ticking, 503 with the same HealthWire body once a chain has not completed a tick for
 * max(3 × TICK_INTERVAL_MS, 5 s). The container health check and the load balancer rely on it.
 */
import { HealthWireSchema, type HealthWire } from '@arb/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { tickStallAfterMs } from '../runtime/orchestrator.js';
import { createTestServer, type TestServer } from '../testing/testServer.js';

let server: TestServer | null = null;
afterEach(async () => {
  vi.restoreAllMocks();
  await server?.close();
  server = null;
});

async function health(s: TestServer): Promise<{ status: number; body: HealthWire }> {
  const res = await s.app.inject({ method: 'GET', url: '/api/health' });
  // Same shape whatever the status: a failing check must still say which feeds are up.
  return { status: res.statusCode, body: HealthWireSchema.parse(res.json()) };
}

describe('GET /api/health liveness', () => {
  it('derives the stall threshold from the tick interval with a 5 s floor', () => {
    expect(tickStallAfterMs(100)).toBe(5_000);
    expect(tickStallAfterMs(1_000)).toBe(5_000);
    expect(tickStallAfterMs(2_000)).toBe(6_000);
    expect(tickStallAfterMs(60_000)).toBe(180_000);
  });

  it('answers 200 right after start and while both chains tick', async () => {
    server = await createTestServer();
    expect(await health(server)).toMatchObject({ status: 200, body: { ok: true } });
    server.ticks(30);
    expect(await health(server)).toMatchObject({ status: 200, body: { ok: true } });
    // Between two ticks nothing is late.
    server.clock.advance(999);
    expect((await health(server)).status).toBe(200);
  });

  it('answers 503 once a chain whose tick throws has been silent past the threshold, and recovers', async () => {
    server = await createTestServer();
    const { clock, orchestrator } = server;
    server.ticks(3);
    const broken = vi.spyOn(orchestrator.runtime('solana'), 'tick').mockImplementation(() => {
      throw new Error('feature computation failed');
    });

    // The last good solana tick was at t0; the threshold for a 1 s tick is 5 s.
    clock.advance(5_000);
    expect(broken).toHaveBeenCalledTimes(5);
    expect(await health(server)).toMatchObject({ status: 200, body: { ok: true } });
    clock.advance(1);
    const stalled = await health(server);
    expect(stalled.status).toBe(503);
    expect(stalled.body.ok).toBe(false);
    // The other chain is fine and the payload still describes both.
    expect(stalled.body.chains.ethereum.feeds.length).toBe(7);
    expect(stalled.body.chains.solana.feeds.length).toBe(7);
    expect(orchestrator.runtime('ethereum').tickCount).toBeGreaterThan(8);

    broken.mockRestore();
    clock.advance(999);
    expect(await health(server)).toMatchObject({ status: 200, body: { ok: true } });
  });

  it('answers 503 when a chain timer has stopped firing', async () => {
    server = await createTestServer({ TICK_INTERVAL_MS: '2000' });
    const { clock, orchestrator } = server;
    server.ticks(2);
    orchestrator.runtime('ethereum').stop();
    clock.advance(6_000);
    expect((await health(server)).status).toBe(200);
    clock.advance(1);
    expect(await health(server)).toMatchObject({ status: 503, body: { ok: false } });
  });

  it('answers 503 once the orchestrator is stopped', async () => {
    server = await createTestServer();
    await server.orchestrator.stop();
    expect(await health(server)).toMatchObject({ status: 503, body: { ok: false, uptimeSec: 0 } });
  });
});
