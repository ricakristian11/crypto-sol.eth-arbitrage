import { describe, expect, it } from 'vitest';
import { FeedAbortError, FeedConfigError } from '../errors.js';
import { createFakeClock } from '../testing/fakeClock.js';
import { RateLimiter } from './rateLimiter.js';

describe('RateLimiter', () => {
  it('validates its parameters', () => {
    expect(() => new RateLimiter(0)).toThrow(FeedConfigError);
    expect(() => new RateLimiter(1, 0)).toThrow(FeedConfigError);
  });

  it('hands out the burst immediately and refills continuously', () => {
    const clock = createFakeClock();
    const limiter = new RateLimiter(2, 2, clock);
    expect(limiter.tryAcquire()).toBe(true);
    expect(limiter.tryAcquire()).toBe(true);
    expect(limiter.tryAcquire()).toBe(false);
    expect(limiter.waitMs()).toBe(500);
    clock.advance(250);
    expect(limiter.tryAcquire()).toBe(false);
    clock.advance(250);
    expect(limiter.tryAcquire()).toBe(true);
    clock.advance(10_000);
    expect(limiter.available()).toBe(2);
  });

  it('serves acquire() callers in FIFO order on the clock', async () => {
    const clock = createFakeClock();
    const limiter = new RateLimiter(1, 1, clock);
    const order: string[] = [];
    void limiter.acquire().then(() => order.push('a'));
    void limiter.acquire().then(() => order.push('b'));
    void limiter.acquire().then(() => order.push('c'));
    await clock.advanceAsync(0, 10);
    expect(order).toEqual(['a']);
    await clock.advanceAsync(1_000, 100);
    expect(order).toEqual(['a', 'b']);
    await clock.advanceAsync(1_000, 100);
    expect(order).toEqual(['a', 'b', 'c']);
  });

  it('rejects with FeedAbortError when the signal fires while waiting', async () => {
    const clock = createFakeClock();
    const limiter = new RateLimiter(1, 1, clock);
    expect(limiter.tryAcquire()).toBe(true);
    const controller = new AbortController();
    const pending = limiter.acquire(controller.signal);
    await clock.advanceAsync(0, 10);
    controller.abort();
    await expect(pending).rejects.toBeInstanceOf(FeedAbortError);
    // the queue stays usable for the next caller
    await clock.advanceAsync(1_000, 100);
    await expect(limiter.acquire()).resolves.toBeUndefined();
  });
});
