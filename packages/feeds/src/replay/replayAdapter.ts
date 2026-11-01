import { promises as fs } from 'node:fs';
import path from 'node:path';
import { venuesForChain, type Chain, type FeedStatus, type MarketSnapshot } from '@arb/core';
import { FeedConfigError, FeedParseError, errorMessage } from '../errors.js';
import {
  noopLogger,
  systemClock,
  type Clock,
  type FeedAdapter,
  type FeedSink,
  type Logger,
  type TimerHandle,
} from '../types.js';
import { snapshotFromLine } from './jsonl.js';

export const REPLAY_ADAPTER_ID = 'replay';
export const DEFAULT_REPLAY_MAX_BYTES = 512 * 1024 * 1024;

export interface ReplayAdapterOptions {
  file: string;
  /** Root the file must stay inside (SECURITY §3.10 `REPLAY_FILE` rule). */
  root?: string;
  /** 1 = real time, 10 = ten times faster. */
  speed?: number;
  loop?: boolean;
  maxBytes?: number;
  clock?: Clock;
  logger?: Logger;
}

/** Reads a JSONL history file; blank lines are skipped, invalid lines throw FeedParseError. */
export async function loadSnapshots(
  file: string,
  maxBytes = DEFAULT_REPLAY_MAX_BYTES,
): Promise<MarketSnapshot[]> {
  const stat = await fs.stat(file);
  if (stat.size > maxBytes) {
    throw new FeedParseError(`replay file larger than ${String(maxBytes)} bytes`);
  }
  const text = await fs.readFile(file, 'utf8');
  const snapshots: MarketSnapshot[] = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = (lines[i] ?? '').trim();
    if (line === '') continue;
    try {
      snapshots.push(snapshotFromLine(line));
    } catch (error) {
      throw new FeedParseError(`${path.basename(file)}:${String(i + 1)}: ${errorMessage(error)}`);
    }
  }
  return snapshots;
}

/**
 * Replays recorded MarketSnapshots at a speed factor. Quotes are re-stamped to the clock's current
 * time (so staleness tracking works) and badged `source: 'replay'`.
 */
export class ReplayAdapter implements FeedAdapter {
  readonly id = REPLAY_ADAPTER_ID;
  readonly kind = 'replay' as const;
  readonly venues: readonly string[];
  readonly file: string;
  readonly speed: number;
  private readonly clock: Clock;
  private readonly logger: Logger;
  private readonly loop: boolean;
  private snapshots: MarketSnapshot[] = [];
  private index = 0;
  private sink: FeedSink | null = null;
  private timer: TimerHandle | null = null;
  private emitted = 0;
  private finished = false;

  constructor(
    readonly chain: Chain,
    private readonly options: ReplayAdapterOptions,
  ) {
    this.file = path.resolve(options.file);
    if (options.root !== undefined) {
      const root = path.resolve(options.root);
      if (!this.file.startsWith(root + path.sep)) {
        throw new FeedConfigError(`replay file '${this.file}' is outside '${root}'`);
      }
    }
    this.speed = options.speed ?? 1;
    if (!Number.isFinite(this.speed) || this.speed <= 0) {
      throw new FeedConfigError('replay speed must be > 0');
    }
    this.loop = options.loop ?? false;
    this.clock = options.clock ?? systemClock;
    this.logger = options.logger ?? noopLogger;
    this.venues = venuesForChain(chain).map((v) => v.id);
  }

  get emittedCount(): number {
    return this.emitted;
  }

  get done(): boolean {
    return this.finished;
  }

  async start(sink: FeedSink): Promise<void> {
    if (this.sink !== null) return;
    this.sink = sink;
    const all = await loadSnapshots(this.file, this.options.maxBytes);
    this.snapshots = all.filter((s) => s.chain === this.chain).sort((a, b) => a.ts - b.ts);
    if (this.sink !== sink) return; // stopped while loading
    if (this.snapshots.length === 0) {
      this.finished = true;
      sink.onStatus(
        this.status('down', `no ${this.chain} snapshots in ${path.basename(this.file)}`),
      );
      return;
    }
    this.logger.info(
      {
        chain: this.chain,
        file: path.basename(this.file),
        snapshots: this.snapshots.length,
        speed: this.speed,
      },
      'replay started',
    );
    this.index = 0;
    this.finished = false;
    sink.onStatus(this.status('live', 'replaying'));
    this.emitCurrent();
  }

  stop(): Promise<void> {
    if (this.timer !== null) {
      this.clock.clearTimeout(this.timer);
      this.timer = null;
    }
    const sink = this.sink;
    this.sink = null;
    sink?.onStatus(this.status('down', 'stopped'));
    return Promise.resolve();
  }

  private emitCurrent(): void {
    const sink = this.sink;
    const current = this.snapshots[this.index];
    if (sink === null || current === undefined) return;
    const now = this.clock.now();
    if (current.networkFee !== undefined) sink.onNetworkFee({ ...current.networkFee, ts: now });
    for (const quote of current.quotes) {
      sink.onQuote({ ...quote, fee: { ...quote.fee }, source: 'replay', ts: now });
    }
    this.emitted += 1;
    this.scheduleNext(current);
  }

  private scheduleNext(current: MarketSnapshot): void {
    const next = this.snapshots[this.index + 1];
    if (next === undefined) {
      if (this.loop && this.snapshots.length > 1) {
        // wrap around after the same gap as the last step of the file
        const previous = this.snapshots[this.index - 1];
        this.index = 0;
        this.timer = this.clock.setTimeout(
          () => {
            this.timer = null;
            this.emitCurrent();
          },
          this.delayFor(previous ?? current, current),
        );
        return;
      }
      this.finished = true;
      this.sink?.onStatus(this.status('down', 'replay finished'));
      return;
    }
    this.index += 1;
    this.timer = this.clock.setTimeout(
      () => {
        this.timer = null;
        this.emitCurrent();
      },
      this.delayFor(current, next),
    );
  }

  private delayFor(from: MarketSnapshot, to: MarketSnapshot | undefined): number {
    if (to === undefined) return 0;
    const gap = Math.max(0, to.ts - from.ts);
    return Math.max(1, Math.round(gap / this.speed));
  }

  private status(health: FeedStatus['health'], message: string): FeedStatus {
    return {
      id: this.id,
      chain: this.chain,
      kind: this.kind,
      health,
      source: 'replay',
      lastTs: this.emitted === 0 ? null : this.clock.now(),
      message,
    };
  }
}
