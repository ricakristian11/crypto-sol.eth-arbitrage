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
  /** Quote units reserved on the buy venue until the execution settles. */
  reservedQuote: bigint;
  /** Base units reserved on the sell venue (inventory executions only). */
  reservedBase: bigint;
}

/** Running totals for one venue pair; `PairStats` is derived from them in `metrics()`. */
interface PairAggregate {
  n: number;
  wins: number;
  sumBps: number;
  totalNetUsd: number;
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
 *
 * Inventory (CEX-leg) fills are rebalanced in the same settlement: the base bought on the buy venue
 * is moved to the sell venue and the notional is moved back, which is the operation `rebalanceCostBps`
 * pays for. Venues therefore keep their seeded split and a one-directional flow cannot drain one.
 * The transfer is instantaneous in this model: bridge / withdrawal time is not simulated, so funds
 * are never "in transit" (reservations still stop concurrent pending executions from sharing them).
 */
export class PaperEngine {
  readonly venues: readonly Venue[];
  private readonly baseDecimals: number;
  private readonly quoteDecimals: number;
  private balances = new Map<string, VenueBalance>();
  private seeded = false;
  private markMid: number | null = null;
  private startingEquity = 0;
  /** The most recent `config.maxTradeLog` trades; older ones are dropped (metrics are not). */
  private tradeLog: PaperTrade[] = [];
  /** Aggregates over every trade settled since the last reset, maintained in `finish()`. */
  private tradeCount = 0;
  private winCount = 0;
  private sumNetBps = 0;
  private totalNetUsd = 0;
  private pairAggregates = new Map<string, PairAggregate>();
  private pending: PendingExecution[] = [];
  private inFlight = new Set<string>();
  /** Funds committed to pending executions, per venue, so concurrent schedules cannot overdraw a ledger. */
  private reservedQuote = new Map<string, bigint>();
  private reservedBase = new Map<string, bigint>();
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

  /** Quote units on `venue` not committed to a pending execution. */
  availableQuote(venue: string): bigint {
    return this.balance(venue).quote - (this.reservedQuote.get(venue) ?? 0n);
  }

  /** Base units on `venue` not committed to a pending execution. */
  availableBase(venue: string): bigint {
    return this.balance(venue).base - (this.reservedBase.get(venue) ?? 0n);
  }

  private reserve(map: Map<string, bigint>, venue: string, amount: bigint): void {
    map.set(venue, (map.get(venue) ?? 0n) + amount);
  }

  private release(map: Map<string, bigint>, venue: string, amount: bigint): void {
    const next = (map.get(venue) ?? 0n) - amount;
    if (next < 0n) throw new PaperError(`reservation underflow on '${venue}'`);
    if (next === 0n) map.delete(venue);
    else map.set(venue, next);
  }

  equityUsd(): number {
    const mid = this.markMid ?? 0;
    let total = 0;
    for (const b of this.balances.values()) {
      total +=
        bigintToUsd(b.quote, this.quoteDecimals, 1) + bigintToUsd(b.base, this.baseDecimals, mid);
    }
    return total;
  }

  /** Schedules an execution when the decision passed and the engine can fund it. */
  consider(opp: Opportunity, decision: GateDecision, now: number): ConsiderResult {
    if (opp.chain !== this.chain) return 'rejected:chain';
    this.lastTs = Math.max(this.lastTs, now);
    if (!this.seeded)
      this.observeMid(opp.notionalUsd / bigintToUsd(opp.baseAmount, this.baseDecimals, 1), now);
    if (!this.settingsState.autoTrade) return 'rejected:auto-trade-off';
    if (opp.netBps <= this.settingsState.minNetBps) return 'rejected:min-net';
    if (!decision.pass) return 'rejected:gate';
    const key = makePairKey(opp.buyVenue, opp.sellVenue);
    if (this.inFlight.has(key)) return 'rejected:in-flight';
    // Funding is checked against balances net of what pending executions already committed, so two
    // pairs sharing a buy (or sell) venue cannot both be scheduled against the same funds.
    const quoteNeeded = this.usdToQuote(opp.notionalUsd);
    const baseNeeded = opp.executionClass === 'inventory' ? opp.baseAmount : 0n;
    if (this.availableQuote(opp.buyVenue) < quoteNeeded) return 'rejected:balance';
    if (baseNeeded > 0n && this.availableBase(opp.sellVenue) < baseNeeded)
      return 'rejected:balance';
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
      reservedQuote: quoteNeeded,
      reservedBase: baseNeeded,
    });
    this.reserve(this.reservedQuote, opp.buyVenue, quoteNeeded);
    if (baseNeeded > 0n) this.reserve(this.reservedBase, opp.sellVenue, baseNeeded);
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
      const outcome =
        repriceTs === null ? null : realizeExecution(history, p.opp, p.settleTs - p.opp.ts);
      if (outcome === null) {
        const lastTs = history.lastTs();
        if (repriceTs === null || lastTs === null || lastTs < repriceTs) {
          remaining.push(p);
          continue;
        }
        // History reached the settle time but a leg has no usable quote (none, or only one older
        // than the chain's freshness bound, i.e. a stalled feed): the execution cannot complete.
        settled.push(
          this.finish(
            p,
            'failed',
            -(p.opp.fees.buyNetworkFeeUsd + p.opp.fees.sellNetworkFeeUsd),
            p.opp.baseAmount,
            p.settleTs,
          ),
        );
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
      } else if (!this.canFill(p, repriced)) {
        // The re-priced legs need more than the venue holds (the buy price fell, so more base was
        // bought than the sell venue can deliver): the sell leg cannot be placed, only fees are paid.
        status = 'failed';
        realized = -networkFees;
      } else {
        status = 'filled';
        realized = repriced.netUsd;
      }
      // The mark stays owned by observeMid() (the chain reference mid): marking at the traded pair's
      // own mids would move equity by half the dislocation on every trade.
      settled.push(this.finish(p, status, realized, repriced.baseAmount, outcome.ts));
    }
    this.pending = remaining;
    return settled;
  }

  /** Whether the balances (net of other pending executions) cover the re-priced legs of `p`. */
  private canFill(p: PendingExecution, repriced: Opportunity): boolean {
    const opp = p.opp;
    const quoteFree = this.availableQuote(opp.buyVenue) + p.reservedQuote;
    if (quoteFree < this.usdToQuote(opp.notionalUsd)) return false;
    if (opp.executionClass !== 'inventory') return true;
    const baseFree = this.availableBase(opp.sellVenue) + p.reservedBase;
    return baseFree >= repriced.baseAmount;
  }

  private finish(
    p: PendingExecution,
    status: TradeStatus,
    realizedNetUsd: number,
    baseAmount: bigint,
    settledTs: number,
  ): PaperTrade {
    this.release(this.reservedQuote, p.opp.buyVenue, p.reservedQuote);
    if (p.reservedBase > 0n) this.release(this.reservedBase, p.opp.sellVenue, p.reservedBase);
    this.applyBalances(p.opp, status, realizedNetUsd);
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
    this.record(trade);
    this.realizedPnl += realizedNetUsd;
    if (this.realizedPnl > this.peakRealizedPnl) this.peakRealizedPnl = this.realizedPnl;
    const drawdown = this.peakRealizedPnl - this.realizedPnl;
    if (drawdown > this.maxDrawdown) this.maxDrawdown = drawdown;
    this.pushEquity(settledTs);
    return trade;
  }

  /** Appends to the bounded trade log and folds the trade into the running aggregates. */
  private record(trade: PaperTrade): void {
    this.tradeLog.push(trade);
    if (this.tradeLog.length > this.config.maxTradeLog) {
      this.tradeLog = this.tradeLog.slice(this.tradeLog.length - this.config.maxTradeLog);
    }
    const bps = (trade.realizedNetUsd / trade.notionalUsd) * 10_000;
    const win = trade.realizedNetUsd > 0;
    this.tradeCount += 1;
    if (win) this.winCount += 1;
    this.sumNetBps += bps;
    this.totalNetUsd += trade.realizedNetUsd;
    const pair = this.pairAggregates.get(trade.pairKey) ?? {
      n: 0,
      wins: 0,
      sumBps: 0,
      totalNetUsd: 0,
    };
    pair.n += 1;
    if (win) pair.wins += 1;
    pair.sumBps += bps;
    pair.totalNetUsd += trade.realizedNetUsd;
    this.pairAggregates.set(trade.pairKey, pair);
  }

  /**
   * Atomic: both legs execute from one wallet in one transaction, so the quote leaves the buy venue
   * and returns there plus the net; nothing is parked on the sell venue and base never rests.
   * Inventory: the trade moves `baseAmount` from the sell venue to the buy venue and the notional
   * (plus the net) the other way; the rebalance that the realised net was already charged for then
   * moves the base and the notional back. Netted, only the sell venue's quote changes, by the
   * realised net, and base is untouched on both venues.
   * Reverted/failed: only the network fees leave the buy venue.
   */
  private applyBalances(opp: Opportunity, status: TradeStatus, realizedNetUsd: number): void {
    const buy = this.balance(opp.buyVenue);
    const sell = this.balance(opp.sellVenue);
    if (status !== 'filled') {
      buy.quote += this.usdToQuote(realizedNetUsd);
      return;
    }
    const net = this.usdToQuote(realizedNetUsd);
    if (opp.executionClass === 'atomic') {
      buy.quote += net;
      return;
    }
    // Trade:     buy.quote −= N, buy.base += baseAmount, sell.base −= baseAmount, sell.quote += N + net
    // Rebalance: buy.base −= baseAmount, sell.base += baseAmount, sell.quote −= N, buy.quote += N
    const sellFree = this.availableQuote(opp.sellVenue);
    if (net >= 0n || sellFree + net >= 0n) {
      sell.quote += net;
      return;
    }
    // A loss larger than the sell venue's free quote: it can only send back what it has, so the
    // shortfall stays out of the notional returned to the buy venue (which held at least N for
    // this execution). The loss is booked in full and neither ledger goes negative.
    const fromSell = sellFree > 0n ? sellFree : 0n;
    sell.quote -= fromSell;
    buy.quote += net + fromSell;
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

  /** Over every trade settled since the last reset (O(pairs), independent of the trade log cap). */
  metrics(): PaperMetrics {
    const trades = this.tradeCount;
    const byPair: Record<string, PairStats> = {};
    for (const [key, p] of this.pairAggregates) {
      byPair[key] = {
        n: p.n,
        hitRate: p.wins / p.n,
        totalNetUsd: p.totalNetUsd,
        avgNetBps: p.sumBps / p.n,
      };
    }
    return {
      trades,
      wins: this.winCount,
      losses: trades - this.winCount,
      winRate: trades === 0 ? 0 : this.winCount / trades,
      avgNetBps: trades === 0 ? 0 : this.sumNetBps / trades,
      totalNetUsd: this.totalNetUsd,
      // Peak-to-trough of cumulative realised trading PnL (inventory mark-to-market excluded).
      maxDrawdownUsd: this.maxDrawdown,
      byPair,
    };
  }

  /** The most recent trades, oldest first: at most `limit`, and never more than `config.maxTradeLog`. */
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

  /**
   * Clears balances, trades and pending executions; settings are kept. Re-seeds at the next
   * observed mid. The trade counter is not reset: ids stay unique for the life of the process so
   * the audit log and any client ledger merging by id never see two different trades share one.
   */
  reset(): void {
    for (const v of this.venues) this.balances.set(v.id, { base: 0n, quote: 0n });
    this.seeded = false;
    this.markMid = null;
    this.startingEquity = 0;
    this.tradeLog = [];
    this.tradeCount = 0;
    this.winCount = 0;
    this.sumNetBps = 0;
    this.totalNetUsd = 0;
    this.pairAggregates = new Map<string, PairAggregate>();
    this.pending = [];
    this.inFlight = new Set<string>();
    this.reservedQuote = new Map<string, bigint>();
    this.reservedBase = new Map<string, bigint>();
    this.curve = [];
    this.realizedPnl = 0;
    this.peakRealizedPnl = 0;
    this.maxDrawdown = 0;
  }
}
