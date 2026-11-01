import { createRng } from '@arb/core';
import { describe, expect, it } from 'vitest';
import { FeedAbortError } from '../errors.js';
import { createFakeClock } from '../testing/fakeClock.js';
import { fullJitterDelayMs, sleep, withRetry } from './retry.js';

describe('fullJitterDelayMs', () => {
  it('draws uniformly in [0, min(cap, base·2^attempt))', () => {
    expect(fullJitterDelayMs(0, 500, 30_000, () => 0.5)).toBe(250);
    expect(fullJitterDelayMs(3, 500, 30_000, () => 0.5)).toBe(2_000);
    expect(fullJitterDelayMs(10, 500, 30_000, () => 0.5)).toBe(15_000);
    expect(fullJitterDelayMs(2, 500, 30_000, () => 0)).toBe(0);
    expect(fullJitterDelayMs(2, 500, 30_000, () => 0.999)).toBe(1_998);
  });

  it('is deterministic with a seeded core Rng', () => {
    const a = createRng(7);
    const b = createRng(7);
    const da = Array.from({ length: 5 }, (_, i) =>
      fullJitterDelayMs(i, 500, 30_000, () => a.next()),
    );
    const db = Array.from({ length: 5 }, (_, i) =>
      fullJitterDelayMs(i, 500, 30_000, () => b.next()),
    );
    expect(da).toEqual(db);
    expect(da.every((d, i) => d >= 0 && d < Math.min(30_000, 500 * 2 ** i))).toBe(true);
  });
});

describe('withRetry', () => {
  it('retries with backoff on the injected clock and returns the first success', async () => {
    const clock = createFakeClock();
    let calls = 0;
    const delays: number[] = [];
    const promise = withRetry(
      () => {
        calls += 1;
        return calls < 3
          ? Promise.reject(new Error(`fail ${String(calls)}`))
          : Promise.resolve('ok');
      },
      {
        attempts: 5,
        baseMs: 100,
        capMs: 1_000,
        clock,
        random: () => 0.5,
        onRetry: (info) => delays.push(info.delayMs),
      },
    );
    await clock.advanceAsync(50, 10);
    expect(calls).toBe(1);
    await clock.advanceAsync(100, 10);
    expect(calls).toBe(2);
    await clock.advanceAsync(100, 10);
    await expect(promise).resolves.toBe('ok');
    expect(calls).toBe(3);
    expect(delays).toEqual([50, 100]);
  });

  it('rethrows the last error once attempts are exhausted', async () => {
    const clock = createFakeClock();
    const outcome = withRetry(() => Promise.reject(new Error('nope')), {
      attempts: 2,
      baseMs: 10,
      capMs: 10,
      clock,
      random: () => 0,
    }).then(
      () => 'resolved',
      (error: unknown) => error,
    );
    await clock.advanceAsync(50, 5);
    expect(await outcome).toBeInstanceOf(Error);
    expect((await outcome) as Error).toHaveProperty('message', 'nope');
  });

  it('stops immediately when shouldRetry says no', async () => {
    const clock = createFakeClock();
    let calls = 0;
    await expect(
      withRetry(
        () => {
          calls += 1;
          return Promise.reject(new Error('fatal'));
        },
        { attempts: 5, clock, shouldRetry: () => false },
      ),
    ).rejects.toThrow('fatal');
    expect(calls).toBe(1);
    expect(clock.pending()).toBe(0);
  });

  it('aborts a pending backoff sleep', async () => {
    const clock = createFakeClock();
    const controller = new AbortController();
    const outcome = withRetry(() => Promise.reject(new Error('x')), {
      attempts: 3,
      baseMs: 1_000,
      capMs: 1_000,
      clock,
      random: () => 0.9,
      signal: controller.signal,
    }).then(
      () => 'resolved',
      (error: unknown) => error,
    );
    await clock.advanceAsync(10, 10);
    controller.abort();
    expect(await outcome).toBeInstanceOf(FeedAbortError);
    expect(clock.pending()).toBe(0);
  });
});

describe('sleep', () => {
  it('resolves after ms on the clock and rejects on abort', async () => {
    const clock = createFakeClock();
    let done = false;
    void sleep(clock, 100).then(() => {
      done = true;
    });
    await clock.advanceAsync(99, 50);
    expect(done).toBe(false);
    await clock.advanceAsync(1, 1);
    expect(done).toBe(true);
    const controller = new AbortController();
    controller.abort();
    await expect(sleep(clock, 10, controller.signal)).rejects.toBeInstanceOf(FeedAbortError);
  });
});
