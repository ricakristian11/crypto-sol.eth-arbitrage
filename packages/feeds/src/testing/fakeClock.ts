import type { Clock, TimerHandle } from '../types.js';

interface FakeTimer {
  id: number;
  due: number;
  fn: () => void;
  intervalMs: number | null;
  cancelled: boolean;
}

/** Deterministic clock for tests: timers fire only when `advance()` is called. */
export interface FakeClock extends Clock {
  /** Moves time forward, firing due timers in due-time order (ties by creation order). */
  advance(ms: number): void;
  /** Like `advance` but flushes microtasks/I/O callbacks every `stepMs` so async chains progress. */
  advanceAsync(ms: number, stepMs?: number): Promise<void>;
  /** Number of armed timers. */
  pending(): number;
}

export function flushPromises(): Promise<void> {
  return new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
}

/** One trip through the timers phase (fires due real timers such as viem's batch scheduler) and the check phase. */
function yieldToEventLoop(): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(() => {
      setImmediate(resolve);
    }, 1);
  });
}

/**
 * Lets pending I/O settle without moving fake time: fetch bodies, streams and the short real timers
 * libraries use internally (viem batches `eth_call`s on a 0 ms timer). ≈ `rounds` ms of real time.
 */
export async function settle(rounds = 25): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await yieldToEventLoop();
}

export const FAKE_CLOCK_START_TS = 1_700_000_000_000;

export function createFakeClock(start: number = FAKE_CLOCK_START_TS): FakeClock {
  let now = start;
  let nextId = 1;
  const timers = new Map<object, FakeTimer>();

  const arm = (fn: () => void, ms: number, intervalMs: number | null): TimerHandle => {
    const delay = Math.max(0, Number.isFinite(ms) ? ms : 0);
    const timer: FakeTimer = { id: nextId, due: now + delay, fn, intervalMs, cancelled: false };
    nextId += 1;
    const handle = {};
    timers.set(handle, timer);
    return handle;
  };

  const cancel = (handle: TimerHandle): void => {
    const timer = timers.get(handle);
    if (timer !== undefined) {
      timer.cancelled = true;
      timers.delete(handle);
    }
  };

  const nextDue = (limit: number): [object, FakeTimer] | null => {
    let best: [object, FakeTimer] | null = null;
    for (const entry of timers) {
      const timer = entry[1];
      if (timer.due > limit) continue;
      if (
        best === null ||
        timer.due < best[1].due ||
        (timer.due === best[1].due && timer.id < best[1].id)
      ) {
        best = entry;
      }
    }
    return best;
  };

  const advance = (ms: number): void => {
    const target = now + Math.max(0, ms);
    for (;;) {
      const entry = nextDue(target);
      if (entry === null) break;
      const [handle, timer] = entry;
      now = Math.max(now, timer.due);
      if (timer.intervalMs === null) {
        timers.delete(handle);
      } else {
        timer.due += Math.max(1, timer.intervalMs);
      }
      if (!timer.cancelled) timer.fn();
    }
    now = target;
  };

  return {
    now: () => now,
    setTimeout: (fn, ms) => arm(fn, ms, null),
    clearTimeout: cancel,
    setInterval: (fn, ms) => arm(fn, ms, Math.max(1, ms)),
    clearInterval: cancel,
    advance,
    advanceAsync: async (ms, stepMs = 100) => {
      let remaining = Math.max(0, ms);
      while (remaining > 0) {
        const step = Math.min(stepMs, remaining);
        advance(step);
        remaining -= step;
        await settle(2);
      }
      await settle(2);
    },
    pending: () => timers.size,
  };
}
