import {
  DEFAULT_MAX_QUOTE_AGE_MS,
  evaluatePair,
  impliedRebalanceCostBps,
  isFreshQuote,
} from './arbitrage.js';
import { HistoryError } from './errors.js';
import type { Chain, MarketSnapshot, Opportunity, VenueQuote } from './types.js';

/**
 * Ring buffer of MarketSnapshots for one chain, ordered by ts (non-decreasing).
 * Lookups are at-or-before a timestamp, so consumers can never see the future.
 */
export class History {
  private readonly buf: (MarketSnapshot | undefined)[];
  private start = 0;
  private count = 0;

  constructor(
    readonly chain: Chain,
    readonly maxLen: number,
  ) {
    if (!Number.isInteger(maxLen) || maxLen <= 0)
      throw new HistoryError('maxLen must be a positive integer');
    this.buf = new Array<MarketSnapshot | undefined>(maxLen);
  }

  get size(): number {
    return this.count;
  }

  push(snapshot: MarketSnapshot): void {
    if (snapshot.chain !== this.chain) throw new HistoryError('snapshot chain mismatch');
    if (!Number.isFinite(snapshot.ts)) throw new HistoryError('snapshot ts must be finite');
    const last = this.latest();
    if (last !== null && snapshot.ts < last.ts) {
      throw new HistoryError(`out-of-order snapshot: ${String(snapshot.ts)} < ${String(last.ts)}`);
    }
    if (this.count === this.maxLen) {
      this.buf[this.start] = snapshot;
      this.start = (this.start + 1) % this.maxLen;
    } else {
      this.buf[(this.start + this.count) % this.maxLen] = snapshot;
      this.count += 1;
    }
  }

  /** Logical index: 0 = oldest. */
  at(index: number): MarketSnapshot {
    if (!Number.isInteger(index) || index < 0 || index >= this.count) {
      throw new HistoryError(`index out of range: ${String(index)}`);
    }
    const item = this.buf[(this.start + index) % this.maxLen];
    if (item === undefined) throw new HistoryError('corrupt ring buffer');
    return item;
  }

  latest(): MarketSnapshot | null {
    return this.count === 0 ? null : this.at(this.count - 1);
  }

  first(): MarketSnapshot | null {
    return this.count === 0 ? null : this.at(0);
  }

  lastTs(): number | null {
    return this.latest()?.ts ?? null;
  }

  /** Index of the latest snapshot with ts ≤ `ts`, or −1. Binary search over the logical order. */
  indexAtOrBefore(ts: number): number {
    let lo = 0;
    let hi = this.count - 1;
    let best = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (this.at(mid).ts <= ts) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return best;
  }

  /** Timestamp of the first snapshot strictly after `ts`, or null when none has been observed yet. */
  nextTsAfter(ts: number): number | null {
    const idx = this.indexAtOrBefore(ts) + 1;
    return idx < this.count ? this.at(idx).ts : null;
  }

  snapshotAt(ts: number): MarketSnapshot | null {
    const idx = this.indexAtOrBefore(ts);
    return idx < 0 ? null : this.at(idx);
  }

  quotesAt(ts: number): readonly VenueQuote[] | null {
    return this.snapshotAt(ts)?.quotes ?? null;
  }

  quoteAt(ts: number, venue: string): VenueQuote | null {
    return this.quotesAt(ts)?.find((q) => q.venue === venue) ?? null;
  }

  /** The last `n` snapshots at or before `endTs` (default: everything), oldest first. */
  window(n: number, endTs: number = Number.POSITIVE_INFINITY): MarketSnapshot[] {
    const end = this.indexAtOrBefore(endTs);
    if (end < 0 || n <= 0) return [];
    const begin = Math.max(0, end - n + 1);
    const out: MarketSnapshot[] = [];
    for (let i = begin; i <= end; i += 1) out.push(this.at(i));
    return out;
  }

  toArray(): MarketSnapshot[] {
    return this.window(this.count);
  }

  clear(): void {
    this.buf.fill(undefined);
    this.start = 0;
    this.count = 0;
  }
}

export interface RealizedOutcome {
  /** Timestamp the legs were re-priced at (opp.ts + latencyMs). */
  ts: number;
  latencyMs: number;
  buy: VenueQuote;
  sell: VenueQuote;
  /** The same opportunity re-evaluated at the re-priced levels. */
  repriced: Opportunity;
  realizedNetUsd: number;
  realizedNetBps: number;
}

/**
 * Re-prices an opportunity with the quotes at `opp.ts + latencyMs` (nearest at-or-before).
 * Returns null while the history has not yet reached that time, or when a leg has no usable quote
 * then: none at all, or only one older than `maxQuoteAgeMs` at the re-pricing time (default: the
 * chain's `DEFAULT_MAX_QUOTE_AGE_MS`, the same limit `findOpportunities` trades on). A snapshot keeps a
 * venue's last quote while its feed is stalled; without the bound an opportunity created by that
 * stall would be re-priced against the very quote that created it and booked at the phantom price.
 */
export function realizeOutcome(
  history: History,
  opp: Opportunity,
  latencyMs: number,
  maxQuoteAgeMs: number = DEFAULT_MAX_QUOTE_AGE_MS[history.chain],
): RealizedOutcome | null {
  if (latencyMs < 0) throw new HistoryError('latencyMs must be ≥ 0');
  if (!(maxQuoteAgeMs >= 0)) throw new HistoryError('maxQuoteAgeMs must be ≥ 0');
  const target = opp.ts + latencyMs;
  const last = history.lastTs();
  if (last === null || last < target) return null;
  const snapshot = history.snapshotAt(target);
  if (snapshot === null) return null;
  const buy = snapshot.quotes.find((q) => q.venue === opp.buyVenue);
  const sell = snapshot.quotes.find((q) => q.venue === opp.sellVenue);
  if (buy === undefined || sell === undefined) return null;
  if (!isFreshQuote(buy, target, maxQuoteAgeMs) || !isFreshQuote(sell, target, maxQuoteAgeMs))
    return null;
  const repriced = evaluatePair(buy, sell, {
    notionalUsd: opp.notionalUsd,
    rebalanceCostBps: impliedRebalanceCostBps(opp),
    executionClass: opp.executionClass,
    now: target,
  });
  return {
    ts: target,
    latencyMs,
    buy,
    sell,
    repriced,
    realizedNetUsd: repriced.netUsd,
    realizedNetBps: repriced.netBps,
  };
}

/**
 * Time at which an execution sent at `opp.ts` with `latencyMs` is re-priced: no earlier than
 * `opp.ts + latencyMs`, and never against a snapshot that was not observed after the send (the first
 * sample after `opp.ts`). Null until such a sample exists. A leg's quote inside that snapshot may
 * still predate the send (a pool that did not move this block, a briefly stalled feed); how old it
 * may be is bounded by `realizeOutcome`'s `maxQuoteAgeMs`.
 */
export function executionRepriceTs(
  history: History,
  opp: Opportunity,
  latencyMs: number,
): number | null {
  const next = history.nextTsAfter(opp.ts);
  if (next === null) return null;
  return Math.max(opp.ts + latencyMs, next);
}

/**
 * `realizeOutcome` at `executionRepriceTs`; what the paper engine and the training loop both use.
 * Null means "not observable yet" until the history reaches `executionRepriceTs`, and "no usable
 * quote for a leg" from then on (the engine books the execution as failed, training skips the sample).
 */
export function realizeExecution(
  history: History,
  opp: Opportunity,
  latencyMs: number,
  maxQuoteAgeMs: number = DEFAULT_MAX_QUOTE_AGE_MS[history.chain],
): RealizedOutcome | null {
  const ts = executionRepriceTs(history, opp, latencyMs);
  if (ts === null) return null;
  return realizeOutcome(history, opp, ts - opp.ts, maxQuoteAgeMs);
}
