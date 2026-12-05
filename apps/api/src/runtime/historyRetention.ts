/**
 * Retention for the JSONL history the recorder writes (docs/ENVIRONMENTS.md `HISTORY_RETENTION_DAYS`).
 * The recorder only appends, one `<chain>-<YYYY-MM-DD>.jsonl` file per chain and UTC day, so without
 * this the directory grows by roughly 380 MB a day at the default tick. Files older than the
 * retention are deleted at start and at every UTC day rollover; only regular files directly inside
 * the directory whose name matches the recorder's own pattern are ever touched.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { CHAINS } from '@arb/core';
import { errorMessage, type Clock, type Logger, type TimerHandle } from '@arb/feeds';

const DAY_MS = 86_400_000;
const HISTORY_FILE = /^([a-z]+)-(\d{4}-\d{2}-\d{2})\.jsonl$/;
const KNOWN_CHAINS: ReadonlySet<string> = new Set<string>(CHAINS);

/** UTC day index (days since the epoch) of a recorder file name, or null for any other name. */
export function historyFileDay(name: string): number | null {
  const match = HISTORY_FILE.exec(name);
  if (match === null) return null;
  const chain = match[1];
  const day = match[2];
  if (chain === undefined || day === undefined || !KNOWN_CHAINS.has(chain)) return null;
  const ts = Date.parse(`${day}T00:00:00.000Z`);
  // `Date.parse` rolls impossible dates over (02-30 → 03-02): only accept an exact round trip.
  if (!Number.isFinite(ts) || new Date(ts).toISOString().slice(0, 10) !== day) return null;
  return ts / DAY_MS;
}

export function msUntilNextUtcDay(now: number): number {
  return DAY_MS - (((now % DAY_MS) + DAY_MS) % DAY_MS);
}

export interface PruneHistoryOptions {
  dir: string;
  /** Files whose UTC day is more than this many days before today are deleted; 0 keeps everything. */
  retentionDays: number;
  now: number;
}

/** Deletes expired recorder files and returns their names (sorted). A missing directory is empty. */
export async function pruneHistory(options: PruneHistoryOptions): Promise<string[]> {
  if (options.retentionDays <= 0) return [];
  const oldestKept = Math.floor(options.now / DAY_MS) - options.retentionDays;
  let entries;
  try {
    entries = await fs.readdir(options.dir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const deleted: string[] = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const day = historyFileDay(entry.name);
    if (day === null || day >= oldestKept) continue;
    await fs.rm(path.join(options.dir, entry.name), { force: true });
    deleted.push(entry.name);
  }
  return deleted.sort();
}

export interface HistoryRetentionOptions {
  dir: string;
  retentionDays: number;
  clock: Clock;
  logger: Logger;
}

export interface HistoryRetention {
  /** Prunes once and arms the day-rollover timer. Never rejects: a failed prune is logged. */
  start: () => Promise<void>;
  /** Cancels the timer and waits for a prune in flight. */
  stop: () => Promise<void>;
  /** Resolves when no prune is running (tests). */
  idle: () => Promise<void>;
}

export function createHistoryRetention(options: HistoryRetentionOptions): HistoryRetention {
  const { dir, retentionDays, clock, logger } = options;
  let timer: TimerHandle | null = null;
  let running = false;
  let work: Promise<void> = Promise.resolve();

  const prune = (): Promise<void> => {
    work = work.then(async () => {
      try {
        const deleted = await pruneHistory({ dir, retentionDays, now: clock.now() });
        if (deleted.length > 0) {
          logger.info({ retentionDays, deleted }, 'history files past retention deleted');
        }
      } catch (error) {
        logger.warn({ err: errorMessage(error) }, 'history retention failed');
      }
    });
    return work;
  };

  const arm = (): void => {
    timer = clock.setTimeout(() => {
      timer = null;
      if (!running) return;
      void prune();
      arm();
    }, msUntilNextUtcDay(clock.now()));
  };

  return {
    start: async () => {
      if (running || retentionDays <= 0) return;
      running = true;
      await prune();
      // `stop()` may have run while the first prune was in flight.
      if (running && timer === null) arm();
    },
    stop: async () => {
      running = false;
      if (timer !== null) {
        clock.clearTimeout(timer);
        timer = null;
      }
      await work;
    },
    idle: () => work,
  };
}
