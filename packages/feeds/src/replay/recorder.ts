import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { Chain, MarketSnapshot } from '@arb/core';
import { FeedConfigError, errorMessage } from '../errors.js';
import { noopLogger, type Logger } from '../types.js';
import { snapshotToLine } from './jsonl.js';

export interface HistoryRecorderOptions {
  /** Directory for `<chain>-<YYYY-MM-DD>.jsonl` files; created on first append. */
  dir: string;
  /** Optional root the directory must stay inside (SECURITY §3.10 `HISTORY_DIR` rule). */
  root?: string;
  logger?: Logger;
}

/** File name for a snapshot: internal strings only, never request input. */
export function historyFileName(chain: Chain, ts: number): string {
  const day = new Date(ts).toISOString().slice(0, 10);
  return `${chain}-${day}.jsonl`;
}

/**
 * Appends MarketSnapshots as JSONL (ARCHITECTURE §11 row 11: optional, in-order, one file per chain
 * and UTC day). Writes are serialised so lines never interleave.
 */
export class HistoryRecorder {
  readonly dir: string;
  private readonly logger: Logger;
  private queue: Promise<void> = Promise.resolve();
  private ready = false;
  private closed = false;
  private written = 0;

  constructor(options: HistoryRecorderOptions) {
    this.dir = path.resolve(options.dir);
    if (options.root !== undefined) {
      const root = path.resolve(options.root);
      if (this.dir !== root && !this.dir.startsWith(root + path.sep)) {
        throw new FeedConfigError(`history dir '${this.dir}' is outside '${root}'`);
      }
    }
    this.logger = options.logger ?? noopLogger;
  }

  get lines(): number {
    return this.written;
  }

  /** Resolves when the line is on disk; failures are logged and rethrown to the caller only. */
  append(snapshot: MarketSnapshot): Promise<void> {
    if (this.closed) return Promise.reject(new FeedConfigError('recorder is closed'));
    const line = snapshotToLine(snapshot);
    const file = path.join(this.dir, historyFileName(snapshot.chain, snapshot.ts));
    const task = this.queue.then(async () => {
      if (!this.ready) {
        await fs.mkdir(this.dir, { recursive: true });
        this.ready = true;
      }
      await fs.appendFile(file, `${line}\n`, { encoding: 'utf8', mode: 0o644 });
      this.written += 1;
    });
    this.queue = task.catch((error: unknown) => {
      this.logger.error({ file, err: errorMessage(error) }, 'history append failed');
    });
    return task;
  }

  /** Waits for pending writes; later appends are refused. */
  async close(): Promise<void> {
    this.closed = true;
    await this.queue;
  }
}
