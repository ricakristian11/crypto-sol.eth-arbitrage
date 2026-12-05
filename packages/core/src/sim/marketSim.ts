import { gweiToWei, networkFeeUsdFor } from '../fees.js';
import { quoteFromCexTick, quoteFromDexMid, type QuoteMeta } from '../quotes.js';
import { createRng, type Rng } from '../rng.js';
import { TOKENS, pairForChain } from '../tokens.js';
import type { Chain, NetworkFeeState, VenueQuote } from '../types.js';
import { venuesForChain, type Venue } from '../venues.js';
import {
  mergeProfile,
  profileFor,
  type ChainProfile,
  type ProfileOverrides,
  type VenueProfile,
} from './venueProfiles.js';

export const REGIMES = ['calm', 'volatile'] as const;
export type Regime = (typeof REGIMES)[number];

export interface Dislocation {
  venue: string;
  bps: number;
  halfLifeSec: number;
  startTs: number;
}

export interface SimTick {
  ts: number;
  dtSec: number;
  fairPriceUsd: number;
  regime: Regime;
  quotes: VenueQuote[];
  networkFee: NetworkFeeState;
  /** Network fee (USD) of one swap per venue (0 for CEX). */
  networkFeeUsd: Record<string, number>;
  /** Active dislocations after decay, for diagnostics and tests. */
  dislocations: Dislocation[];
}

export interface MarketSimulatorOptions {
  notionalUsd?: number;
}

interface VenueState {
  venue: Venue;
  profile: VenueProfile;
  basisBps: number;
  staleRemaining: number;
  previous: VenueQuote | null;
}

/** Longest slice (s) the hidden state is advanced by in one step; see `MarketSimulator.tick`. */
export const MAX_SIM_STEP_SEC = 1;
/** Upper bound on the sub-steps of one tick, so a single call stays cheap after any gap. */
export const MAX_SIM_SUBSTEPS = 3_600;

/**
 * Deterministic market simulator for one chain (ARCHITECTURE §4 "Simulated feed").
 * Same seed and same tick timestamps ⇒ identical quotes.
 *
 * The basis and fee processes are advanced with an explicit Euler step, which is only stable while
 * θ·dt < 2 (dt < 6.7 s for a CEX basis). `tick` therefore advances the state in sub-steps of at most
 * `MAX_SIM_STEP_SEC`, so any tick spacing (a 12 s or 60 s tick, a suspended process) gives the same
 * process as 1 s ticks; ticks of at most 1 s take exactly one step, as before. Quotes, stale draws and
 * the DEX update schedule stay per tick.
 */
export class MarketSimulator {
  readonly profile: ChainProfile;
  readonly notionalUsd: number;
  private readonly rng: Rng;
  private readonly venues: VenueState[];
  private fair: number;
  private regime: Regime = 'calm';
  private lastTs: number | null = null;
  private dislocations: Dislocation[] = [];
  /** log of cuPrice (µ-lamports/CU) or of baseFee (gwei). */
  private logFee: number;
  private nextDexUpdateTs: number | null = null;

  constructor(
    readonly chain: Chain,
    readonly seed: number,
    overrides: ProfileOverrides = {},
    options: MarketSimulatorOptions = {},
  ) {
    this.profile = mergeProfile(profileFor(chain), overrides);
    this.notionalUsd = options.notionalUsd ?? 1_000;
    this.rng = createRng(seed);
    this.fair = this.profile.initialPriceUsd;
    this.logFee = Math.log(
      this.profile.fee.kind === 'solana'
        ? this.profile.fee.cuPriceMeanMicroLamports
        : this.profile.fee.baseFeeMeanGwei,
    );
    this.venues = venuesForChain(chain).map((venue) => {
      const profile = this.profile.venues[venue.id];
      if (profile === undefined) throw new RangeError(`no simulator profile for venue ${venue.id}`);
      return { venue, profile, basisBps: profile.basisMeanBps, staleRemaining: 0, previous: null };
    });
  }

  get fairPriceUsd(): number {
    return this.fair;
  }

  get currentRegime(): Regime {
    return this.regime;
  }

  tick(now: number): SimTick {
    if (this.lastTs !== null && now < this.lastTs)
      throw new RangeError('simulator time must not go backwards');
    const from = this.lastTs ?? now;
    const dt = (now - from) / 1000;
    this.lastTs = now;
    this.advance(from, now, dt);
    const networkFee = this.feeState(now);
    const dexUpdate = this.dexUpdateDue(now);
    const quotes: VenueQuote[] = [];
    const networkFeeUsd: Record<string, number> = {};
    for (const v of this.venues) {
      const feeUsd = networkFeeUsdFor(v.venue, networkFee, this.fair);
      networkFeeUsd[v.venue.id] = feeUsd;
      quotes.push(this.quoteFor(v, now, feeUsd, dexUpdate));
    }
    return {
      ts: now,
      dtSec: dt,
      fairPriceUsd: this.fair,
      regime: this.regime,
      quotes,
      networkFee,
      networkFeeUsd,
      dislocations: this.dislocations.map((d) => ({
        ...d,
        bps: this.currentDislocationBps(d, now),
      })),
    };
  }

  /** Advances regime, fair price, bases, dislocations and the fee from `from` to `now` (dt seconds). */
  private advance(from: number, now: number, dt: number): void {
    let start = from;
    let span = dt;
    const maxSpan = MAX_SIM_SUBSTEPS * MAX_SIM_STEP_SEC;
    if (span > maxSpan) {
      // Everything except the fair price mean-reverts within seconds to minutes and has forgotten
      // the start of such a gap; the fair price takes the excess in one (exact) GBM step.
      this.stepFair(span - maxSpan);
      start = now - maxSpan * 1000;
      span = maxSpan;
    }
    const steps = Math.max(1, Math.ceil(span / MAX_SIM_STEP_SEC));
    const slice = span / steps;
    for (let k = 1; k <= steps; k += 1) {
      const ts = k === steps ? now : Math.round(start + k * slice * 1000);
      this.stepRegime(slice);
      this.stepFair(slice);
      for (const v of this.venues) this.stepBasis(v, slice);
      this.stepDislocations(ts, slice);
      this.stepFee(slice);
    }
  }

  private stepRegime(dt: number): void {
    const r = this.profile.regime;
    if (this.regime === 'calm') {
      if (this.rng.chance(r.pCalmToVolatilePerSec * dt)) this.regime = 'volatile';
    } else if (this.rng.chance(r.pVolatileToCalmPerSec * dt)) {
      this.regime = 'calm';
    }
  }

  private stepFair(dt: number): void {
    const r = this.profile.regime;
    const sigma =
      (this.regime === 'calm' ? r.calmVolBpsPerSqrtSec : r.volatileVolBpsPerSqrtSec) / 10_000;
    const z = this.rng.normal();
    this.fair *= Math.exp(sigma * Math.sqrt(dt) * z - 0.5 * sigma * sigma * dt);
  }

  private stepBasis(v: VenueState, dt: number): void {
    const p = v.profile;
    const z = this.rng.normal();
    v.basisBps +=
      p.basisThetaPerSec * (p.basisMeanBps - v.basisBps) * dt + p.basisVolBps * Math.sqrt(dt) * z;
  }

  private currentDislocationBps(d: Dislocation, now: number): number {
    return d.bps * Math.pow(0.5, (now - d.startTs) / 1000 / d.halfLifeSec);
  }

  private stepDislocations(now: number, dt: number): void {
    const p = this.profile.dislocation;
    this.dislocations = this.dislocations.filter(
      (d) => Math.abs(this.currentDislocationBps(d, now)) >= p.floorBps,
    );
    if (dt <= 0 || !this.rng.chance(p.ratePerSec * dt)) return;
    const weights = this.venues.map((v) => v.profile.dislocationWeight);
    const total = weights.reduce((a, b) => a + b, 0);
    let pick = this.rng.uniform(0, total);
    let target = this.venues[this.venues.length - 1];
    for (let i = 0; i < this.venues.length; i += 1) {
      pick -= weights[i] ?? 0;
      if (pick <= 0) {
        target = this.venues[i];
        break;
      }
    }
    if (target === undefined) return;
    const tail = this.rng.chance(p.tailProb);
    const magnitude = tail
      ? this.rng.uniform(p.maxBps, p.tailMaxBps)
      : this.rng.uniform(p.minBps, p.maxBps);
    const sign = this.rng.chance(0.5) ? 1 : -1;
    this.dislocations.push({
      venue: target.venue.id,
      bps: sign * magnitude,
      halfLifeSec: this.rng.uniform(p.halfLifeMinSec, p.halfLifeMaxSec),
      startTs: now,
    });
  }

  private stepFee(dt: number): void {
    const f = this.profile.fee;
    const mean = Math.log(f.kind === 'solana' ? f.cuPriceMeanMicroLamports : f.baseFeeMeanGwei);
    const lo = Math.log(f.kind === 'solana' ? f.cuPriceMinMicroLamports : f.baseFeeMinGwei);
    const hi = Math.log(f.kind === 'solana' ? f.cuPriceMaxMicroLamports : f.baseFeeMaxGwei);
    const z = this.rng.normal();
    this.logFee +=
      f.thetaPerSec * (mean - this.logFee) * dt + f.logVolPerSqrtSec * Math.sqrt(dt) * z;
    if (dt > 0 && this.rng.chance(f.spikeProbPerSec * dt))
      this.logFee += Math.log(f.spikeMultiplier);
    this.logFee = Math.min(hi, Math.max(lo, this.logFee));
  }

  private feeState(now: number): NetworkFeeState {
    const f = this.profile.fee;
    if (f.kind === 'solana') {
      return {
        chain: 'solana',
        ts: now,
        cuPriceMicroLamports: BigInt(Math.round(Math.exp(this.logFee))),
        baseFeeLamports: 5_000n,
        jitoTipLamports: BigInt(Math.round(f.jitoTipLamports)),
      };
    }
    return {
      chain: 'ethereum',
      ts: now,
      baseFeePerGasWei: gweiToWei(Math.exp(this.logFee)),
      priorityFeePerGasWei: gweiToWei(f.priorityFeeGwei),
    };
  }

  /** DEX pools update on slot/block boundaries; between them the previous quote is re-emitted. */
  private dexUpdateDue(now: number): boolean {
    const interval = this.profile.dexUpdateIntervalMs;
    if (this.nextDexUpdateTs === null || now >= this.nextDexUpdateTs) {
      const base = this.nextDexUpdateTs ?? now;
      const periods = Math.floor((now - base) / interval) + 1;
      this.nextDexUpdateTs = base + periods * interval;
      return true;
    }
    return false;
  }

  private venueMid(v: VenueState, now: number): number {
    let bps = v.basisBps;
    for (const d of this.dislocations)
      if (d.venue === v.venue.id) bps += this.currentDislocationBps(d, now);
    return this.fair * (1 + bps / 10_000);
  }

  private quoteFor(
    v: VenueState,
    now: number,
    networkFeeUsd: number,
    dexUpdate: boolean,
  ): VenueQuote {
    const stale = this.drawStale(v);
    if (v.previous !== null && (stale || (v.venue.kind === 'dex' && !dexUpdate))) return v.previous;
    const meta: QuoteMeta = {
      venue: v.venue.id,
      chain: this.chain,
      pair: pairForChain(this.chain),
      ts: now,
      source: 'simulated',
    };
    const mid = this.venueMid(v, now);
    let quote: VenueQuote;
    if (v.venue.kind === 'cex') {
      const half = v.profile.spreadBps / 2 / 10_000;
      quote = quoteFromCexTick(
        { bid: mid * (1 - half), ask: mid * (1 + half), last: mid },
        this.notionalUsd,
        v.venue.feeBps,
        { topOfBookUsd: v.profile.topOfBookUsd, slippageBpsPer10k: v.profile.slippageBpsPer10k },
        meta,
      );
    } else {
      const tokens = TOKENS[this.chain];
      quote = quoteFromDexMid(
        mid,
        v.profile.tvlUsd,
        v.venue.feeBps,
        this.notionalUsd,
        networkFeeUsd,
        { base: tokens.base.decimals, quote: tokens.quote.decimals },
        meta,
        v.profile.chargedFeeBps === undefined ? {} : { chargedFeeBps: v.profile.chargedFeeBps },
      );
    }
    v.previous = quote;
    return quote;
  }

  private drawStale(v: VenueState): boolean {
    if (v.staleRemaining > 0) {
      v.staleRemaining -= 1;
      return true;
    }
    if (v.previous !== null && this.rng.chance(v.profile.staleProbPerTick)) {
      // A stale run lasts 1..staleTicksMax ticks (this one plus 0..staleTicksMax−1 more);
      // staleTicksMax ≤ 0 means a single stale tick (rng.int needs a non-empty range).
      const max = Math.floor(v.profile.staleTicksMax);
      v.staleRemaining = max >= 1 ? this.rng.int(0, max) : 0;
      return true;
    }
    return false;
  }
}
