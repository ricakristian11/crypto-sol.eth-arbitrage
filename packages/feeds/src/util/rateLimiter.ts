import { FeedConfigError } from '../errors.js';
import { systemClock, type Clock } from '../types.js';
import { sleep } from './retry.js';

/**
 * Token bucket: `ratePerSec` tokens refill continuously up to `burst`. `acquire()` callers are served
 * in FIFO order so a slow poller cannot starve another (AGENTS.md invariant 6).
 */
export class RateLimiter {
  private tokens: number;
  private lastRefill: number;
  private queue: Promise<void> = Promise.resolve();

  constructor(
    readonly ratePerSec: number,
    readonly burst: number = Math.max(1, Math.ceil(ratePerSec)),
    private readonly clock: Clock = systemClock,
  ) {
    if (!Number.isFinite(ratePerSec) || ratePerSec <= 0) {
      throw new FeedConfigError(`ratePerSec must be > 0, got ${String(ratePerSec)}`);
    }
    if (!Number.isFinite(burst) || burst < 1) {
      throw new FeedConfigError(`burst must be ≥ 1, got ${String(burst)}`);
    }
    this.tokens = burst;
    this.lastRefill = clock.now();
  }

  /** Tokens currently available (after refill), for diagnostics and tests. */
  available(): number {
    this.refill();
    return this.tokens;
  }

  /** Takes one token if available without waiting. */
  tryAcquire(): boolean {
    this.refill();
    if (this.tokens >= 1) {
      this.tokens -= 1;
      return true;
    }
    return false;
  }

  /** Milliseconds until one token is available (0 if one is available now). */
  waitMs(): number {
    this.refill();
    if (this.tokens >= 1) return 0;
    return Math.ceil(((1 - this.tokens) / this.ratePerSec) * 1000);
  }

  /** Waits for a token. Rejects with FeedAbortError if `signal` aborts first. */
  acquire(signal?: AbortSignal): Promise<void> {
    const turn = this.queue.then(() => this.waitForToken(signal));
    // Keep the chain alive for the next caller even if this one aborts.
    this.queue = turn.catch(() => undefined);
    return turn;
  }

  private async waitForToken(signal?: AbortSignal): Promise<void> {
    for (;;) {
      if (this.tryAcquire()) return;
      await sleep(this.clock, this.waitMs(), signal);
    }
  }

  private refill(): void {
    const now = this.clock.now();
    const elapsed = Math.max(0, now - this.lastRefill);
    if (elapsed > 0) {
      this.tokens = Math.min(this.burst, this.tokens + (elapsed / 1000) * this.ratePerSec);
      this.lastRefill = now;
    }
  }
}
