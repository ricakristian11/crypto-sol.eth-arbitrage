import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFakeClock } from '@arb/feeds';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../config.js';
import { silentLogger } from '../logger.js';
import { testConfig } from '../testing/testServer.js';
import {
  createHistoryRetention,
  historyFileDay,
  msUntilNextUtcDay,
  pruneHistory,
} from './historyRetention.js';
import { Orchestrator } from './orchestrator.js';

const DAY_MS = 86_400_000;
const NOW = Date.UTC(2026, 11, 5, 13, 30, 0); // 2026-12-05T13:30:00Z

let dir: string | null = null;
afterEach(() => {
  if (dir !== null) rmSync(dir, { recursive: true, force: true });
  dir = null;
});

function tempDir(): string {
  dir = mkdtempSync(path.join(os.tmpdir(), 'arb-retention-'));
  return dir;
}

function touch(directory: string, ...names: string[]): void {
  mkdirSync(directory, { recursive: true });
  for (const name of names) writeFileSync(path.join(directory, name), '{}\n');
}

describe('history retention', () => {
  it('recognises only the recorder file names', () => {
    expect(historyFileDay('solana-2026-12-05.jsonl')).toBe(Date.UTC(2026, 11, 5) / DAY_MS);
    expect(historyFileDay('ethereum-2024-02-29.jsonl')).toBe(Date.UTC(2024, 1, 29) / DAY_MS);
    for (const name of [
      'bitcoin-2026-12-05.jsonl',
      'solana-2026-12-05.jsonl.bak',
      'solana-2026-13-05.jsonl',
      'solana-2026-02-30.jsonl',
      'solana-20261205.jsonl',
      'Solana-2026-12-05.jsonl',
      'my-solana-2026-12-05.jsonl',
      'patterns.json',
    ]) {
      expect(historyFileDay(name)).toBeNull();
    }
  });

  it('deletes recorder files older than the retention and nothing else', async () => {
    const history = path.join(tempDir(), 'history');
    touch(
      history,
      'solana-2026-12-05.jsonl', // today
      'solana-2026-12-03.jsonl', // 2 days old: kept with a 2-day retention
      'solana-2026-12-02.jsonl', // 3 days old
      'ethereum-2026-11-01.jsonl',
      'ethereum-2026-12-04.jsonl',
      'bitcoin-2026-01-01.jsonl',
      'solana-2026-01-01.jsonl.bak',
      'session-2026-01-01.jsonl',
      'notes.txt',
    );
    // Not regular files: a directory and a symlink that merely look like recorder files.
    mkdirSync(path.join(history, 'solana-2026-01-02.jsonl'));
    touch(path.dirname(history), 'outside.jsonl');
    symlinkSync(
      path.join(path.dirname(history), 'outside.jsonl'),
      path.join(history, 'ethereum-2026-01-03.jsonl'),
    );

    const deleted = await pruneHistory({ dir: history, retentionDays: 2, now: NOW });
    expect(deleted).toEqual(['ethereum-2026-11-01.jsonl', 'solana-2026-12-02.jsonl']);
    expect(readdirSync(history).sort()).toEqual([
      'bitcoin-2026-01-01.jsonl',
      'ethereum-2026-01-03.jsonl',
      'ethereum-2026-12-04.jsonl',
      'notes.txt',
      'session-2026-01-01.jsonl',
      'solana-2026-01-01.jsonl.bak',
      'solana-2026-01-02.jsonl',
      'solana-2026-12-03.jsonl',
      'solana-2026-12-05.jsonl',
    ]);
    expect(readdirSync(path.dirname(history))).toContain('outside.jsonl');
  });

  it('keeps everything with a retention of 0 and tolerates a missing directory', async () => {
    const history = path.join(tempDir(), 'history');
    expect(await pruneHistory({ dir: history, retentionDays: 7, now: NOW })).toEqual([]);
    touch(history, 'solana-2020-01-01.jsonl');
    expect(await pruneHistory({ dir: history, retentionDays: 0, now: NOW })).toEqual([]);
    expect(readdirSync(history)).toEqual(['solana-2020-01-01.jsonl']);
  });

  it('prunes at start and again at each UTC day rollover', async () => {
    const history = path.join(tempDir(), 'history');
    touch(history, 'solana-2026-12-02.jsonl', 'solana-2026-12-03.jsonl', 'solana-2026-12-04.jsonl');
    const clock = createFakeClock(NOW);
    expect(msUntilNextUtcDay(NOW)).toBe(10.5 * 3_600_000);
    const retention = createHistoryRetention({
      dir: history,
      retentionDays: 2,
      clock,
      logger: silentLogger(),
    });
    await retention.start();
    expect(readdirSync(history).sort()).toEqual([
      'solana-2026-12-03.jsonl',
      'solana-2026-12-04.jsonl',
    ]);
    expect(clock.pending()).toBe(1);

    await clock.advanceAsync(10.5 * 3_600_000 - 1, 3_600_000);
    expect(readdirSync(history).length).toBe(2);
    await clock.advanceAsync(1);
    await retention.idle();
    expect(readdirSync(history)).toEqual(['solana-2026-12-04.jsonl']);

    await clock.advanceAsync(DAY_MS, 6 * 3_600_000);
    await retention.idle();
    expect(readdirSync(history)).toEqual([]);
    await retention.stop();
    expect(clock.pending()).toBe(0);
  });
});

describe('HISTORY_RETENTION_DAYS', () => {
  it('defaults to 7 days, accepts 0 (keep forever) and rejects junk', () => {
    expect(loadConfig({}).historyRetentionDays).toBe(7);
    expect(loadConfig({ HISTORY_RETENTION_DAYS: '0' }).historyRetentionDays).toBe(0);
    expect(loadConfig({ HISTORY_RETENTION_DAYS: '30' }).historyRetentionDays).toBe(30);
    expect(() => loadConfig({ HISTORY_RETENTION_DAYS: '-1' })).toThrow(/HISTORY_RETENTION_DAYS/);
    expect(() => loadConfig({ HISTORY_RETENTION_DAYS: '1.5' })).toThrow(/HISTORY_RETENTION_DAYS/);
  });

  it('bounds what a running orchestrator leaves in HISTORY_DIR', async () => {
    const root = tempDir();
    const history = path.join(root, 'history');
    const clock = createFakeClock(Date.UTC(2023, 10, 14, 23, 58, 0));
    touch(
      history,
      'solana-2023-11-10.jsonl',
      'ethereum-2023-11-11.jsonl',
      'solana-2023-11-12.jsonl',
      'ethereum-2023-11-13.jsonl',
      'keep.txt',
    );
    const config = testConfig({
      DATA_DIR: root,
      HISTORY_DIR: history,
      HISTORY_RETENTION_DAYS: '2',
      TICK_INTERVAL_MS: '10000',
    });
    const orchestrator = new Orchestrator(config, {
      logger: silentLogger(),
      clock,
      random: () => 0.5,
    });
    await orchestrator.start();
    try {
      const atStart = readdirSync(history);
      expect(atStart).not.toContain('solana-2023-11-10.jsonl');
      expect(atStart).not.toContain('ethereum-2023-11-11.jsonl');
      expect(atStart).toContain('solana-2023-11-12.jsonl');

      // Cross 00:00 UTC: 2023-11-12 is now three days old.
      await clock.advanceAsync(5 * 60_000, 10_000);
    } finally {
      await orchestrator.stop();
    }
    expect(readdirSync(history).sort()).toEqual([
      'ethereum-2023-11-13.jsonl',
      'ethereum-2023-11-14.jsonl',
      'ethereum-2023-11-15.jsonl',
      'keep.txt',
      'solana-2023-11-14.jsonl',
      'solana-2023-11-15.jsonl',
    ]);
  });
});
