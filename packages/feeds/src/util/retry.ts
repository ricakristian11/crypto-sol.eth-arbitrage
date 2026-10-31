import { FeedAbortError } from '../errors.js';
import { systemClock, type Clock, type RandomFn } from '../types.js';

export const DEFAULT_RETRY_ATTEMPTS = 5;
export const DEFAULT_BACKOFF_BASE_MS = 500;
export const DEFAULT_BACKOFF_CAP_MS = 30_000;

/** Full-jitter exponential backoff: delay = rand(0, min(cap, base·2^attempt)), attempt from 0. */
export function fullJitterDelayMs(
  attempt: number,
  baseMs: number,
  capMs: number,
  random: RandomFn,
): number {
  const exponent = Math.max(0, Math.floor(attempt));
  const ceiling = Math.min(capMs, baseMs * 2 ** exponent);
  const r = random();
  const unit = r >= 0 && r < 1 ? r : 0;
  return Math.floor(unit * ceiling);
}

/** Promise that resolves after `ms` on `clock`; rejects with FeedAbortError if `signal` aborts. */
export function sleep(clock: Clock, ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(new FeedAbortError());
      return;
    }
    const onAbort = (): void => {
      clock.clearTimeout(handle);
      reject(new FeedAbortError());
    };
    const handle = clock.setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export interface RetryInfo {
  attempt: number;
  delayMs: number;
  error: unknown;
}

export interface RetryOptions {
  /** Total attempts including the first (≥ 1). */
  attempts?: number;
  baseMs?: number;
  capMs?: number;
  random?: RandomFn;
  clock?: Clock;
  signal?: AbortSignal;
  /** Return false to stop retrying for this error (default: retry everything except aborts). */
  shouldRetry?: (error: unknown, attempt: number) => boolean;
  onRetry?: (info: RetryInfo) => void;
}

/** Runs `fn` until it resolves or `attempts` are exhausted; the last error is rethrown unchanged. */
export async function withRetry<T>(
  fn: (attempt: number) => Promise<T>,
  options: RetryOptions = {},
): Promise<T> {
  const attempts = Math.max(1, Math.floor(options.attempts ?? DEFAULT_RETRY_ATTEMPTS));
  const baseMs = options.baseMs ?? DEFAULT_BACKOFF_BASE_MS;
  const capMs = options.capMs ?? DEFAULT_BACKOFF_CAP_MS;
  const random = options.random ?? Math.random;
  const clock = options.clock ?? systemClock;
  for (let attempt = 0; ; attempt += 1) {
    if (options.signal?.aborted === true) throw new FeedAbortError();
    try {
      return await fn(attempt);
    } catch (error) {
      const last = attempt >= attempts - 1;
      const retryable =
        !(error instanceof FeedAbortError) && (options.shouldRetry?.(error, attempt) ?? true);
      if (last || !retryable) throw error;
      const delayMs = fullJitterDelayMs(attempt, baseMs, capMs, random);
      options.onRetry?.({ attempt, delayMs, error });
      await sleep(clock, delayMs, options.signal);
    }
  }
}
