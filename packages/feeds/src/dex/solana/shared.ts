import type { DexAmounts, SolanaFeeState } from '@arb/core';
import { medianNumber } from '../../util/numbers.js';

export interface DexAmountsOverride {
  amounts: DexAmounts;
  /** Pool mid the legs were sized and quoted at; the on-chain adapter rescales to the live mid. */
  mid: number;
  ts: number;
  latencyMs: number;
}

const RESCALE_SCALE = 10n ** 12n;

/**
 * Moves Jupiter amounts captured at `fromMid` to the pool's current `toMid`, keeping the route's
 * fee + impact ratio: base received per quote spent shrinks with the price, quote received per
 * base sold grows with it. Without this an override up to 15 s old would freeze the venue's
 * effective prices at the capture mid while the quote is stamped fresh.
 */
export function rescaleAmounts(amounts: DexAmounts, fromMid: number, toMid: number): DexAmounts {
  if (!(fromMid > 0) || !(toMid > 0) || !Number.isFinite(fromMid) || !Number.isFinite(toMid)) {
    return amounts;
  }
  if (fromMid === toMid) return amounts;
  const ratio = BigInt(Math.round((toMid / fromMid) * Number(RESCALE_SCALE)));
  if (ratio <= 0n) return amounts;
  return {
    amountInBuy: amounts.amountInBuy,
    amountOutBuy: (amounts.amountOutBuy * RESCALE_SCALE) / ratio,
    amountInSell: amounts.amountInSell,
    amountOutSell: (amounts.amountOutSell * ratio) / RESCALE_SCALE,
  };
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
