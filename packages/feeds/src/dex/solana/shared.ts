import type { DexAmounts, SolanaFeeState } from '@arb/core';
import { medianNumber } from '../../util/numbers.js';

export interface DexAmountsOverride {
  amounts: DexAmounts;
  ts: number;
  latencyMs: number;
}

interface MidEntry {
  mid: number;
  ts: number;
}

/**
 * Exchange point between the on-chain adapter and the Jupiter poller (ARCHITECTURE §3.2): the
 * on-chain adapter publishes pool mids and the fee state; Jupiter publishes impact-inclusive
 * amounts per venue that override the constant-product estimate while fresh.
 */
export class SolanaDexShared {
  feeState: SolanaFeeState | null = null;
  private readonly mids = new Map<string, MidEntry>();
  private readonly overrides = new Map<string, DexAmountsOverride>();

  setMid(venue: string, mid: number, ts: number): void {
    this.mids.set(venue, { mid, ts });
  }

  getMid(venue: string): number | null {
    return this.mids.get(venue)?.mid ?? null;
  }

  /** Median of the pool mids observed within `maxAgeMs` of `now`. */
  referenceMid(now: number, maxAgeMs: number): number | null {
    const fresh: number[] = [];
    for (const entry of this.mids.values()) {
      if (now - entry.ts <= maxAgeMs) fresh.push(entry.mid);
    }
    return medianNumber(fresh);
  }

  setOverride(venue: string, override: DexAmountsOverride): void {
    this.overrides.set(venue, override);
  }

  getOverride(venue: string, now: number, maxAgeMs: number): DexAmountsOverride | null {
    const entry = this.overrides.get(venue);
    if (entry === undefined || now - entry.ts > maxAgeMs) return null;
    return entry;
  }
}
