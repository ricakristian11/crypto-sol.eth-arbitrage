import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { MarketSnapshot, VenueQuote } from '@arb/core';
import { afterEach, describe, expect, it } from 'vitest';
import { FeedConfigError, FeedParseError } from '../errors.js';
import { FeedManager } from '../manager.js';
import { createFakeClock, FAKE_CLOCK_START_TS, settle } from '../testing/fakeClock.js';
import { createRecordingSink } from '../testing/fakeSink.js';
import { snapshotFromLine, snapshotToLine } from './jsonl.js';
import { HistoryRecorder, historyFileName } from './recorder.js';
import { ReplayAdapter, loadSnapshots } from './replayAdapter.js';

function quote(venue: string, ts: number, mid: number): VenueQuote {
  return {
    venue,
    chain: 'solana',
    pair: 'SOL/USDC',
    buyPrice: mid * 1.001,
    sellPrice: mid * 0.999,
    mid,
    bid: mid - 0.01,
    ask: mid + 0.01,
    fee: { lpOrTakerBps: 10, networkFeeUsd: 0.01, impactBps: 1 },
    source: 'live',
    ts,
    latencyMs: 5,
  };
}

function snapshot(ts: number, mid: number): MarketSnapshot {
  return {
    chain: 'solana',
    ts,
    quotes: [quote('binance', ts, mid), quote('raydium', ts, mid + 0.5)],
    networkFee: {
      chain: 'solana',
      ts,
      cuPriceMicroLamports: 20_000n,
      baseFeeLamports: 5_000n,
      jitoTipLamports: 0n,
    },
  };
}

describe('JSONL codec', () => {
  it('round-trips snapshots with bigint fee fields', () => {
    const snap = snapshot(FAKE_CLOCK_START_TS, 150);
    const line = snapshotToLine(snap);
    expect(line).not.toContain('\n');
    expect(JSON.parse(line)).toMatchObject({ networkFee: { cuPriceMicroLamports: '20000' } });
    expect(snapshotFromLine(line)).toEqual(snap);
    const eth: MarketSnapshot = {
      chain: 'ethereum',
      ts: 1,
      quotes: [],
      networkFee: {
        chain: 'ethereum',
        ts: 1,
        baseFeePerGasWei: 2n * 10n ** 9n,
        priorityFeePerGasWei: 10n ** 7n,
      },
    };
    expect(snapshotFromLine(snapshotToLine(eth))).toEqual(eth);
  });

  it('rejects malformed lines', () => {
    expect(() => snapshotFromLine('{"chain":"solana"}')).toThrow(FeedParseError);
    expect(() => snapshotFromLine('{"chain":"solana","ts":1,"quotes":[],"extra":1}')).toThrow(
      FeedParseError,
    );
    expect(() => snapshotFromLine('not json')).toThrow(FeedParseError);
  });
});

describe('HistoryRecorder + ReplayAdapter', () => {
  const dirs: string[] = [];
  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
  });

  async function tempDir(): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'feeds-history-'));
    dirs.push(dir);
    return dir;
  }

  it('appends JSONL per chain and day, then replays it at the speed factor badged replay', async () => {
    const dir = await tempDir();
    const recorder = new HistoryRecorder({ dir: path.join(dir, 'history'), root: dir });
    const t0 = FAKE_CLOCK_START_TS;
    const snaps = [snapshot(t0, 150), snapshot(t0 + 1_000, 151), snapshot(t0 + 3_000, 152)];
    await Promise.all(snaps.map((s) => recorder.append(s)));
    await recorder.close();
    expect(recorder.lines).toBe(3);
    await expect(recorder.append(snaps[0]!)).rejects.toBeInstanceOf(FeedConfigError);
    const file = path.join(dir, 'history', historyFileName('solana', t0));
    expect(path.basename(file)).toBe('solana-2023-11-14.jsonl');
    const text = await readFile(file, 'utf8');
    expect(text.trim().split('\n')).toHaveLength(3);
    expect(await loadSnapshots(file)).toEqual(snaps);

    const clock = createFakeClock(t0 + 100_000);
    const adapter = new ReplayAdapter('solana', { file, root: dir, speed: 2, clock });
    const sink = createRecordingSink();
    await adapter.start(sink);
    expect(sink.quotes.map((q) => q.venue)).toEqual(['binance', 'raydium']);
    expect(sink.quotes.every((q) => q.source === 'replay' && q.ts === clock.now())).toBe(true);
    expect(sink.quotes[0]?.mid).toBe(150);
    expect(sink.fees[0]).toMatchObject({ cuPriceMicroLamports: 20_000n, ts: clock.now() });
    expect(sink.lastStatus()).toMatchObject({
      id: 'replay',
      kind: 'replay',
      health: 'live',
      source: 'replay',
    });
    clock.advance(499); // 1 000 ms gap at speed 2 → 500 ms
    expect(adapter.emittedCount).toBe(1);
    clock.advance(1);
    expect(adapter.emittedCount).toBe(2);
    expect(sink.latest('binance')?.mid).toBe(151);
    clock.advance(1_000); // 2 000 ms gap → 1 000 ms
    expect(adapter.emittedCount).toBe(3);
    expect(sink.latest('binance')?.mid).toBe(152);
    expect(adapter.done).toBe(true);
    expect(sink.lastStatus()).toMatchObject({ health: 'down', message: 'replay finished' });
    await adapter.stop();
  });

  it('loops when asked and emits nothing for another chain', async () => {
    const dir = await tempDir();
    const file = path.join(dir, 'solana.jsonl');
    const t0 = FAKE_CLOCK_START_TS;
    await writeFile(
      file,
      `${snapshotToLine(snapshot(t0, 1))}\n\n${snapshotToLine(snapshot(t0 + 1_000, 2))}\n`,
    );
    const clock = createFakeClock();
    const adapter = new ReplayAdapter('solana', { file, speed: 1, loop: true, clock });
    const sink = createRecordingSink();
    await adapter.start(sink);
    clock.advance(1_000);
    clock.advance(1_000);
    clock.advance(1_000);
    expect(adapter.emittedCount).toBe(4);
    expect(sink.quotes.filter((q) => q.venue === 'binance').map((q) => q.mid)).toEqual([
      1, 2, 1, 2,
    ]);
    await adapter.stop();
    const eth = new ReplayAdapter('ethereum', { file, clock });
    const ethSink = createRecordingSink();
    await eth.start(ethSink);
    expect(ethSink.quotes).toHaveLength(0);
    expect(ethSink.lastStatus()?.health).toBe('down');
    await settle(2);
  });

  it('retries a failed first load on restart and never puts the server path in a status', async () => {
    const dir = await tempDir();
    const file = path.join(dir, 'late.jsonl'); // does not exist yet
    const clock = createFakeClock();
    const adapter = new ReplayAdapter('solana', { file, root: dir, clock });
    const manager = new FeedManager('solana', {
      env: 'dev',
      mode: 'replay',
      fallback: 'none',
      adapters: () => [adapter],
      clock,
      random: () => 0, // restart delay 0: the next clock step retries
    });
    await manager.start();
    const messages = (): string[] => manager.snapshot().statuses.map((s) => s.message ?? '<none>');
    expect(new Set(messages())).toEqual(new Set(['replay file late.jsonl unreadable: ENOENT']));
    // The restart really loads again: still missing, still reported, still retried.
    await clock.advanceAsync(1_000, 500);
    await settle();
    expect(manager.snapshot().quotes).toHaveLength(0);
    expect(messages().every((m) => !m.includes(dir) && m.includes('ENOENT'))).toBe(true);
    const t0 = clock.now();
    await writeFile(
      file,
      [snapshot(t0, 150), snapshot(t0 + 1_000, 151), snapshot(t0 + 2_000, 152)]
        .map(snapshotToLine)
        .join('\n'),
    );
    for (let i = 0; i < 40 && adapter.emittedCount === 0; i += 1) {
      await clock.advanceAsync(1, 1);
      await settle(5);
    }
    expect(adapter.emittedCount).toBe(1);
    const snap = manager.snapshot();
    expect(snap.dataSource).toBe('replay');
    expect(snap.quotes.map((q) => q.venue)).toEqual(['binance', 'raydium']);
    expect(snap.statuses.find((s) => s.id === 'binance')).toMatchObject({ health: 'live' });
    await manager.stop();
  });

  it('keeps the recorded age of every quote: a leg that was stale in the recording stays stale', async () => {
    const dir = await tempDir();
    const file = path.join(dir, 'solana.jsonl');
    const t0 = FAKE_CLOCK_START_TS;
    // As the API records it: `ts` is the snapshot time, each quote keeps its own older `ts`.
    // The keyless Jupiter poller refreshes every 16 s, so its quote lags the snapshot.
    const recorded = (ts: number, jupiterTs: number): MarketSnapshot => ({
      chain: 'solana',
      ts,
      quotes: [quote('binance', ts, 150), quote('jupiter', jupiterTs, 149)],
      networkFee: {
        chain: 'solana',
        ts: ts - 4_000,
        cuPriceMicroLamports: 20_000n,
        baseFeeLamports: 5_000n,
        jitoTipLamports: 0n,
      },
    });
    await writeFile(
      file,
      [
        recorded(t0, t0 - 10_000),
        recorded(t0 + 1_000, t0 - 10_000),
        recorded(t0 + 2_000, t0 + 2_000),
        recorded(t0 + 3_000, t0 + 2_000),
      ]
        .map(snapshotToLine)
        .join('\n'),
    );
    for (const speed of [1, 4]) {
      const clock = createFakeClock(t0 + 500_000);
      const adapter = new ReplayAdapter('solana', { file, root: dir, speed, clock });
      const sink = createRecordingSink();
      const manager = new FeedManager('solana', {
        env: 'dev',
        mode: 'replay',
        fallback: 'none',
        adapters: () => [
          {
            id: adapter.id,
            chain: adapter.chain,
            kind: adapter.kind,
            venues: adapter.venues,
            start: (managerSink) =>
              adapter.start({
                onQuote: (q) => {
                  sink.onQuote(q);
                  managerSink.onQuote(q);
                },
                onStatus: (s) => {
                  managerSink.onStatus(s);
                },
                onNetworkFee: (f) => {
                  sink.onNetworkFee(f);
                  managerSink.onNetworkFee(f);
                },
              }),
            stop: () => adapter.stop(),
          },
        ],
        clock,
      });
      await manager.start();
      const health = (venue: string): string | undefined =>
        manager.snapshot().statuses.find((s) => s.id === venue)?.health;
      // First snapshot: Binance is current, the Jupiter quote is 10 s old, the fee state 4 s old.
      expect(sink.latest('binance')).toMatchObject({ source: 'replay', ts: clock.now() });
      expect(sink.latest('jupiter')).toMatchObject({ source: 'replay', ts: clock.now() - 10_000 });
      expect(sink.fees[0]?.ts).toBe(clock.now() - 4_000);
      expect(health('binance')).toBe('live');
      expect(health('jupiter')).toBe('stale'); // older than 5 s, as it was in the live session
      // Second snapshot, 1 s of recorded time later: the same Jupiter quote is now 11 s old.
      clock.advance(1_000 / speed);
      expect(adapter.emittedCount).toBe(2);
      expect(sink.latest('jupiter')?.ts).toBe(clock.now() - 11_000);
      expect(health('jupiter')).toBe('stale');
      // Third snapshot: Jupiter refreshed in the recording, so it is fresh in the replay too.
      clock.advance(1_000 / speed);
      expect(sink.latest('jupiter')?.ts).toBe(clock.now());
      expect(health('jupiter')).toBe('live');
      await manager.stop();
    }
  });

  it('refuses paths outside the root and reports the line of a corrupt record', async () => {
    const dir = await tempDir();
    expect(() => new HistoryRecorder({ dir: path.join(dir, '..', 'escape'), root: dir })).toThrow(
      FeedConfigError,
    );
    expect(
      () => new ReplayAdapter('solana', { file: path.join(dir, '..', 'x.jsonl'), root: dir }),
    ).toThrow(FeedConfigError);
    const file = path.join(dir, 'bad.jsonl');
    await writeFile(file, `${snapshotToLine(snapshot(1, 1))}\n{"chain":"solana"}\n`);
    await expect(loadSnapshots(file)).rejects.toThrow(/bad\.jsonl:2/);
    await expect(loadSnapshots(file, 10)).rejects.toBeInstanceOf(FeedParseError);
  });
});
