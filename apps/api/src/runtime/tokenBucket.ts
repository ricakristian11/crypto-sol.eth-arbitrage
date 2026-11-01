/** Per-key token bucket (POST /api/patterns/mine rate limit, docs/SECURITY.md §3.7). */
export interface TokenBucketOptions {
  capacity: number;
  /** One token is added every `refillMs`. */
  refillMs: number;
  now: () => number;
  /** Bound on tracked keys; the least recently used key is evicted beyond it. */
  maxKeys?: number;
}

interface Bucket {
  tokens: number;
  updatedAt: number;
}

export interface TakeResult {
  ok: boolean;
  /** Milliseconds until the next token when `ok` is false. */
  retryAfterMs: number;
}

export class TokenBucket {
  private readonly buckets = new Map<string, Bucket>();
  private readonly capacity: number;
  private readonly refillMs: number;
  private readonly now: () => number;
  private readonly maxKeys: number;

  constructor(options: TokenBucketOptions) {
    if (!(options.capacity >= 1) || !(options.refillMs > 0)) {
      throw new RangeError('capacity must be ≥ 1 and refillMs > 0');
    }
    this.capacity = options.capacity;
    this.refillMs = options.refillMs;
    this.now = options.now;
    this.maxKeys = options.maxKeys ?? 10_000;
  }

  take(key: string): TakeResult {
    const now = this.now();
    let bucket = this.buckets.get(key);
    if (bucket === undefined) {
      bucket = { tokens: this.capacity, updatedAt: now };
      this.buckets.set(key, bucket);
      this.evict();
    } else {
      const elapsed = Math.max(0, now - bucket.updatedAt);
      const refill = Math.floor(elapsed / this.refillMs);
      if (refill > 0) {
        bucket.tokens = Math.min(this.capacity, bucket.tokens + refill);
        bucket.updatedAt += refill * this.refillMs;
      }
      // Keep the map in LRU order.
      this.buckets.delete(key);
      this.buckets.set(key, bucket);
    }
    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      if (bucket.tokens === this.capacity - 1) bucket.updatedAt = now;
      return { ok: true, retryAfterMs: 0 };
    }
    return { ok: false, retryAfterMs: Math.max(1, bucket.updatedAt + this.refillMs - now) };
  }

  get size(): number {
    return this.buckets.size;
  }

  private evict(): void {
    while (this.buckets.size > this.maxKeys) {
      const oldest = this.buckets.keys().next();
      if (oldest.done === true) break;
      this.buckets.delete(oldest.value);
    }
  }
}
