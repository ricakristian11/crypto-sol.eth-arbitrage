import { describe, expect, it } from 'vitest';
import { FAKE_CLOCK_START_TS, createFakeClock } from './fakeClock.js';

describe('createFakeClock', () => {
  it('fires timers in due order and advances now()', () => {
    const clock = createFakeClock();
    const fired: string[] = [];
    clock.setTimeout(() => fired.push('b'), 200);
    clock.setTimeout(() => fired.push('a'), 100);
    clock.setTimeout(() => fired.push('c'), 100);
    expect(clock.now()).toBe(FAKE_CLOCK_START_TS);
    clock.advance(150);
    expect(fired).toEqual(['a', 'c']);
    expect(clock.now()).toBe(FAKE_CLOCK_START_TS + 150);
    clock.advance(50);
    expect(fired).toEqual(['a', 'c', 'b']);
    expect(clock.pending()).toBe(0);
  });

  it('repeats intervals and honours clearInterval/clearTimeout', () => {
    const clock = createFakeClock(0);
    let ticks = 0;
    const handle = clock.setInterval(() => {
      ticks += 1;
    }, 10);
    const cancelled = clock.setTimeout(() => {
      ticks += 100;
    }, 5);
    clock.clearTimeout(cancelled);
    clock.advance(35);
    expect(ticks).toBe(3);
    clock.clearInterval(handle);
    clock.advance(100);
    expect(ticks).toBe(3);
  });

  it('advanceAsync lets promise chains between timers progress', async () => {
    const clock = createFakeClock(0);
    const steps: number[] = [];
    clock.setTimeout(() => {
      void Promise.resolve().then(() => {
        steps.push(clock.now());
        clock.setTimeout(() => steps.push(clock.now()), 10);
      });
    }, 10);
    await clock.advanceAsync(30, 10);
    expect(steps).toEqual([10, 20]);
  });
});
