import { describe, expect, it } from 'vitest';
import { TokenBucket } from './tokenBucket.js';

describe('TokenBucket', () => {
  it('allows a burst, then refills one token per interval, per key', () => {
    let now = 0;
    const bucket = new TokenBucket({ capacity: 2, refillMs: 1_000, now: () => now });
    expect(bucket.take('a').ok).toBe(true);
    expect(bucket.take('a').ok).toBe(true);
    const denied = bucket.take('a');
    expect(denied.ok).toBe(false);
    expect(denied.retryAfterMs).toBe(1_000);
    expect(bucket.take('b').ok).toBe(true);
    now = 999;
    expect(bucket.take('a').ok).toBe(false);
    now = 1_000;
    expect(bucket.take('a').ok).toBe(true);
    expect(bucket.take('a').ok).toBe(false);
    now = 5_000;
    expect(bucket.take('a').ok).toBe(true);
    expect(bucket.take('a').ok).toBe(true);
    expect(bucket.take('a').ok).toBe(false);
  });

  it('bounds the number of tracked keys', () => {
    const bucket = new TokenBucket({ capacity: 1, refillMs: 1_000, now: () => 0, maxKeys: 3 });
    for (let i = 0; i < 10; i += 1) bucket.take(`ip-${String(i)}`);
    expect(bucket.size).toBe(3);
  });

  it('rejects invalid options', () => {
    expect(() => new TokenBucket({ capacity: 0, refillMs: 1, now: () => 0 })).toThrow(RangeError);
  });
});
