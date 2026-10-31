import { PaperError } from '../errors.js';
import { executionRepriceTs, realizeExecution, type History } from '../history.js';
import { bigintToUsd, parseUnits } from '../money.js';
import type { Rng } from '../rng.js';
import { TOKENS } from '../tokens.js';
import type {
  Chain,
  EquityPoint,
  GateDecision,
  Opportunity,
  PairStats,
  PaperMetrics,
  PaperSettings,
  PaperState,
  PaperTrade,
  TradeStatus,
  VenueBalance,
} from '../types.js';
import { pairKey as makePairKey, venuesForChain, type Venue } from '../venues.js';
import { fillFailureProbFor, type PaperConfig } from './config.js';

export interface PendingExecution {
  id: string;
  opp: Opportunity;
  decision: GateDecision;
  pairKey: string;
  scheduledTs: number;
  settleTs: number;
  latencyMs: number;
}

export const CONSIDER_RESULTS = [
  'scheduled',
  'rejected:gate',
  'rejected:in-flight',
  'rejected:auto-trade-off',
  'rejected:min-net',
  'rejected:balance',
  'rejected:chain',
] as const;
export type ConsiderResult = (typeof CONSIDER_RESULTS)[number];

/**
 * Paper execution engine for one chain (ARCHITECTURE §3.5). Holds virtual balances per venue as bigint,
 * schedules gated opportunities with chain latency, re-prices them from history, and records trades.
 * Deterministic given the injected Rng and the sequence of calls. There is no signer: nothing is ever sent.
 */
export class PaperEngine {
  readonly venues: readonly Venue[];
  private readonly baseDecimals: number;
  private readonly quoteDecimals: number;
  private balances = new Map<string, VenueBalance>();
  private seeded = false;
  private markMid: number | null = null;
  private startingEquity = 0;
  private tradeLog: PaperTrade[] = [];
  private pending: PendingExecution[] = [];
  private inFlight = new Set<string>();
  private counter = 0;
  private curve: EquityPoint[] = [];
  private realizedPnl = 0;
  private peakRealizedPnl = 0;
  private maxDrawdown = 0;
  private lastTs = 0;
  private settingsState: PaperSettings;

  constructor(
    readonly config: PaperConfig,
    private readonly rng: Rng,
    readonly chain: Chain,
  ) {
    this.venues = venuesForChain(chain);
    this.baseDecimals = TOKENS[chain].base.decimals;
    this.quoteDecimals = TOKENS[chain].quote.decimals;
    this.settingsState = {
      notionalUsd: config.notionalUsd,
      minNetBps: config.minNetBps,
      autoTrade: config.autoTrade,
    };
    for (const v of this.venues) this.balances.set(v.id, { base: 0n, quote: 0n });
  }

  get latencyMs(): number {
    return this.config.chains[this.chain].latencyMs;
  }

  /** Base (uncontested) fill-failure probability of this chain. */
  get fillFailureProb(): number {
    return this.config.chains[this.chain].fillFailureProb;
  }

  /** Fill-failure probability for an opportunity: grows with the expected net (ARCHITECTURE §3.5). */
  fillFailureProbFor(expectedNetBps: number): number {
    return fillFailureProbFor(this.config.chains[this.chain], expectedNetBps);
  }

  isSeeded(): boolean {
    return this.seeded;
  }

  settings(): PaperSettings {
    return { ...this.settingsState };
  }

  updateSettings(patch: Partial<PaperSettings>): PaperSettings {
    const next = { ...this.settingsState, ...patch };
    if (!(next.notionalUsd > 0) || !Number.isFinite(next.minNetBps)) {
      throw new PaperError('invalid paper settings');
    }
    this.settingsState = next;
    return this.settings();
  }

  /** Marks balances to the given reference mid; seeds balances on the first call. */
  observeMid(mid: number, ts: number): void {
    if (!Number.isFinite(mid) || mid <= 0) throw new PaperError('mid must be > 0');
    this.markMid = mid;
    this.lastTs = Math.max(this.lastTs, ts);
    if (!this.seeded) this.seed(mid, ts);
  }

  private seed(mid: number, ts: number): void {
    const quote = parseUnits(this.config.seedQuoteUsd, this.quoteDecimals);
    const base = parseUnits(this.config.seedBaseUsd / mid, this.baseDecimals);
    for (const v of this.venues) this.balances.set(v.id, { base, quote });
    this.seeded = true;
    this.startingEquity = this.equityUsd();
    this.pushEquity(ts);
  }

  private balance(venue: string): VenueBalance {
    const b = this.balances.get(venue);
    if (b === undefined) throw new PaperError(`no balance for venue '${venue}' on ${this.chain}`);
    return b;
  }

  private usdToQuote(usd: number): bigint {
    return parseUnits(usd, this.quoteDecimals);
  }

  equityUsd(): number {
    const mid = this.markMid ?? 0;
    let total = 0;
    for (const b of this.balances.values()) {
      total += bigintToUsd(b.quote, this.quoteDecimals, 1) + bigintToUsd(b.base, this.baseDecimals, mid);
    }
    return total;
  }

  /** Schedules an execution when the decision passed and the engine can fund it. */
  consider(opp: Opportunity, decision: GateDecision, now: number): ConsiderResult {
    if (opp.chain !== this.chain) return 'rejected:chain';
    this.lastTs = Math.max(this.lastTs, now);
    if (!this.seeded) this.observeMid(opp.notionalUsd / bigintToUsd(opp.baseAmount, this.baseDecimals, 1), now);
    if (!this.settingsState.autoTrade) return 'rejected:auto-trade-off';
    if (opp.netBps <= this.settingsState.minNetBps) return 'rejected:min-net';
    if (!decision.pass) return 'rejected:gate';
    const key = makePairKey(opp.buyVenue, opp.sellVenue);
    if (this.inFlight.has(key)) return 'rejected:in-flight';
    const buy = this.balance(opp.buyVenue);
    const sell = this.balance(opp.sellVenue);
    if (buy.quote < this.usdToQuote(opp.notionalUsd)) return 'rejected:balance';
    if (opp.executionClass === 'inventory' && sell.base < opp.baseAmount) return 'rejected:balance';
    this.counter += 1;
    const latencyMs = this.latencyMs;
    this.pending.push({
      id: `${this.chain}-${String(this.counter).padStart(6, '0')}`,
      opp,
      decision,
      pairKey: key,
      scheduledTs: now,
      settleTs: now + latencyMs,
      latencyMs,
    });
    this.inFlight.add(key);
    return 'scheduled';
  }

  get pendingCount(): number {
    return this.pending.length;
  }

  /** Settles every pending execution whose latency has elapsed and whose re-pricing is available. */
  settle(now: number, history: History): PaperTrade[] {
    this.lastTs = Math.max(this.lastTs, now);
    const settled: PaperTrade[] = [];
    const remaining: PendingExecution[] = [];
    for (const p of this.pending) {
      if (p.settleTs > now) {
        remaining.push(p);
        continue;
      }
      const repriceTs = executionRepriceTs(history, p.opp, p.settleTs - p.opp.ts);
      const outcome = repriceTs === null ? null : realizeExecution(history, p.opp, p.settleTs - p.opp.ts);
      if (outcome === null) {
        const lastTs = history.lastTs();
        if (repriceTs === null || lastTs === null || lastTs < repriceTs) {
          remaining.push(p);
          continue;
        }
        // History reached the settle time but a leg has no quote: the execution cannot complete.
        settled.push(this.finish(p, 'failed', -(p.opp.fees.buyNetworkFeeUsd + p.opp.fees.sellNetworkFeeUsd), p.opp.baseAmount, p.settleTs));
        continue;
      }
      const repriced = outcome.repriced;
      const networkFees = repriced.fees.buyNetworkFeeUsd + repriced.fees.sellNetworkFeeUsd;
      const failed = this.rng.chance(this.fillFailureProbFor(p.opp.netBps));
      let status: TradeStatus;
      let realized: number;
      if (failed) {
        status = 'failed';
        realized = -networkFees;
      } else if (p.opp.executionClass === 'atomic' && repriced.netUsd <= 0) {
        status = 'reverted';
        realized = -networkFees;
      } else {
        status = 'filled';
        realized = repriced.netUsd;
      }
      this.markMid = (outcome.buy.mid + outcome.sell.mid) / 2;
      settled.push(this.finish(p, status, realized, repriced.baseAmount, outcome.ts));
    }
    this.pending = remaining;
    return settled;
  }

  private finish(
    p: PendingExecution,
    status: TradeStatus,
    realizedNetUsd: number,
    baseAmount: bigint,
    settledTs: number,
  ): PaperTrade {
    this.applyBalances(p.opp, status, realizedNetUsd, baseAmount);
    this.inFlight.delete(p.pairKey);
    const trade: PaperTrade = {
      id: p.id,
      chain: this.chain,
      buyVenue: p.opp.buyVenue,
      sellVenue: p.opp.sellVenue,
      pairKey: p.pairKey,
      executionClass: p.opp.executionClass,
      notionalUsd: p.opp.notionalUsd,
      baseAmount,
      expectedNetUsd: p.opp.netUsd,
      realizedNetUsd,
      status,
      latencyMs: p.latencyMs,
      gate: { lrPredBps: p.decision.lrPredBps, patternIds: [...p.decision.matchedRuleIds] },
      ts: p.scheduledTs,
      settledTs,
    };
    this.tradeLog.push(trade);
    this.realizedPnl += realizedNetUsd;
    if (this.realizedPnl > this.peakRealizedPnl) this.peakRealizedPnl = this.realizedPnl;
    const drawdown = this.peakRealizedPnl - this.realizedPnl;
    if (drawdown > this.maxDrawdown) this.maxDrawdown = drawdown;
    this.pushEquity(settledTs);
    return trade;
  }

  /**
   * Atomic: quote leaves the buy venue and comes back (plus net) on the sell venue; base never rests.
   * Inventory: base moves from the sell venue to the buy venue, quote the other way.
   * Reverted/failed: only the network fees leave the buy venue.
   */
  private applyBalances(opp: Opportunity, status: TradeStatus, realizedNetUsd: number, baseAmount: bigint): void {
    const buy = this.balance(opp.buyVenue);
    const sell = this.balance(opp.sellVenue);
    if (status !== 'filled') {
      buy.quote += this.usdToQuote(realizedNetUsd);
      return;
    }
    buy.quote -= this.usdToQuote(opp.notionalUsd);
    sell.quote += this.usdToQuote(opp.notionalUsd + realizedNetUsd);
    if (opp.executionClass === 'inventory') {
      buy.base += baseAmount;
      sell.base -= baseAmount;
    }
  }

  private pushEquity(ts: number): void {
    this.curve.push({ ts, equityUsd: this.equityUsd(), realizedPnlUsd: this.realizedPnl });
    if (this.curve.length > this.config.maxEquityCurvePoints) {
      this.curve = this.curve.slice(this.curve.length - this.config.maxEquityCurvePoints);
    }
  }

  /** Adds an equity point without a trade (e.g. once a minute from the orchestrator). */
  snapshotEquity(ts: number): void {
    if (this.seeded) this.pushEquity(ts);
  }

  metrics(): PaperMetrics {
    const trades = this.tradeLog.length;
    let wins = 0;
    let sumBps = 0;
    let total = 0;
    const byPair: Record<string, PairStats> = {};
    const pairWins = new Map<string, number>();
    const pairBps = new Map<string, number>();
    for (const t of this.tradeLog) {
      const bps = (t.realizedNetUsd / t.notionalUsd) * 10_000;
      const win = t.realizedNetUsd > 0;
      if (win) wins += 1;
      sumBps += bps;
      total += t.realizedNetUsd;
      const pair = byPair[t.pairKey] ?? { n: 0, hitRate: 0, totalNetUsd: 0, avgNetBps: 0 };
      const w = (pairWins.get(t.pairKey) ?? 0) + (win ? 1 : 0);
      const b = (pairBps.get(t.pairKey) ?? 0) + bps;
      pairWins.set(t.pairKey, w);
      pairBps.set(t.pairKey, b);
      pair.n += 1;
      pair.hitRate = w / pair.n;
      pair.totalNetUsd += t.realizedNetUsd;
      pair.avgNetBps = b / pair.n;
      byPair[t.pairKey] = pair;
    }
    return {
      trades,
      wins,
      losses: trades - wins,
      winRate: trades === 0 ? 0 : wins / trades,
      avgNetBps: trades === 0 ? 0 : sumBps / trades,
      totalNetUsd: total,
      // Peak-to-trough of cumulative realised trading PnL (inventory mark-to-market excluded).
      maxDrawdownUsd: this.maxDrawdown,
      byPair,
    };
  }

  trades(limit?: number): PaperTrade[] {
    const all = this.tradeLog;
    if (limit === undefined || limit >= all.length) return [...all];
    return all.slice(all.length - Math.max(0, limit));
  }

  state(): PaperState {
    const balances: Record<string, VenueBalance> = {};
    for (const [venue, b] of this.balances) balances[venue] = { base: b.base, quote: b.quote };
    const equity = this.equityUsd();
    return {
      chain: this.chain,
      ts: this.lastTs,
      balances,
      markMidUsd: this.markMid,
      equityUsd: equity,
      startingEquityUsd: this.startingEquity,
      pnlUsd: equity - this.startingEquity,
      realizedPnlUsd: this.realizedPnl,
      inventoryPnlUsd: equity - this.startingEquity - this.realizedPnl,
      metrics: this.metrics(),
      equityCurve: [...this.curve],
      lastTrades: this.trades(this.config.maxLastTrades),
      settings: this.settings(),
      inFlight: this.pending.length,
    };
  }

  /** Clears balances, trades and pending executions; settings are kept. Re-seeds at the next observed mid. */
  reset(): void {
    for (const v of this.venues) this.balances.set(v.id, { base: 0n, quote: 0n });
    this.seeded = false;
    this.markMid = null;
    this.startingEquity = 0;
    this.tradeLog = [];
    this.pending = [];
    this.inFlight = new Set<string>();
    this.counter = 0;
    this.curve = [];
    this.realizedPnl = 0;
    this.peakRealizedPnl = 0;
    this.maxDrawdown = 0;
  }
}
