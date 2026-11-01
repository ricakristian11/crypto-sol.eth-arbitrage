import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PaperStateWireSchema, SignalsWireSchema, paperStateToWire } from '@arb/core';
import { MarketSnapshotLineSchema } from '@arb/feeds';
import { afterEach, describe, expect, it } from 'vitest';
import { createTestServer, type TestServer } from '../testing/testServer.js';

let server: TestServer | null = null;
let dir: string | null = null;
afterEach(async () => {
  await server?.close();
  server = null;
  if (dir !== null) rmSync(dir, { recursive: true, force: true });
  dir = null;
});

describe('ChainRuntime', () => {
  it('ticks on the injected clock, keeps history and trains the signal online', async () => {
    server = await createTestServer();
    const rt = server.orchestrator.runtime('solana');
    expect(rt.tickCount).toBe(1);
    expect(rt.history.size).toBe(1);
    // Training samples need an opportunity above −10 bps net (core's trainMinNetBps) that is then
    // re-priced after the chain latency; with seed 7 the first one lands after ≈ 80 ticks.
    server.ticks(150);
    expect(rt.tickCount).toBe(151);
    expect(rt.history.size).toBe(151);
    expect(rt.signal.size).toBeGreaterThan(0);
    expect(rt.snapshots().length).toBe(rt.signal.size);
    const signals = rt.signals();
    expect(SignalsWireSchema.parse(signals)).toEqual(signals);
    const state = paperStateToWire(rt.paperState());
    expect(PaperStateWireSchema.parse(state)).toEqual(state);
    expect(state.markMidUsd).not.toBeNull();
    const digest = rt.digest();
    expect(digest.chain).toBe('solana');
    expect(digest.windowSamples).toBe(151);
    expect(digest.pairs.length).toBe(42);
  });

  it('is idempotent for an earlier timestamp and emits typed events', async () => {
    server = await createTestServer();
    const rt = server.orchestrator.runtime('ethereum');
    const seen: string[] = [];
    rt.on('tick', (t) => seen.push(`tick:${String(t.quotes.length)}`));
    rt.on('paper_state', () => seen.push('paper_state'));
    const first = rt.tick(server.clock.now() + 5_000);
    const earlier = rt.tick(server.clock.now());
    expect(earlier.ts).toBe(first.ts);
    expect(seen.filter((s) => s.startsWith('tick:7')).length).toBe(2);
    expect(rt.updateSettings({ minNetBps: 7 }).minNetBps).toBe(7);
    expect(seen).toContain('paper_state');
    expect(rt.resetPaper().metrics.trades).toBe(0);
  });

  it('broadcasts feed_status on a health/source/message change only, not on every quote', async () => {
    server = await createTestServer();
    const rt = server.orchestrator.runtime('ethereum');
    let statusEvents = 0;
    let tickEvents = 0;
    rt.on('feed_status', () => {
      statusEvents += 1;
    });
    rt.on('tick', () => {
      tickEvents += 1;
    });
    server.ticks(8); // every tick advances lastTs of every simulated venue
    expect(tickEvents).toBe(8);
    expect(statusEvents).toBe(0);
    expect(rt.feedStatuses().every((s) => s.health === 'live')).toBe(true);
  });

  it('records one JSONL snapshot per tick when HISTORY_DIR is set', async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'arb-data-'));
    const historyDir = path.join(dir, 'history');
    server = await createTestServer({ DATA_DIR: dir, HISTORY_DIR: historyDir });
    server.ticks(3);
    await server.close();
    const stopped = server;
    server = null;
    expect(stopped.config.historyDir).toBe(historyDir);
    const files = readdirSync(historyDir).sort();
    expect(files.length).toBe(2);
    expect(files.some((f) => f.startsWith('solana-'))).toBe(true);
    const lines = readFileSync(path.join(historyDir, files[0]!), 'utf8').trim().split('\n');
    expect(lines.length).toBe(4);
    for (const line of lines) {
      const parsed = MarketSnapshotLineSchema.parse(JSON.parse(line));
      expect(parsed.quotes.length).toBe(7);
    }
  });
});
