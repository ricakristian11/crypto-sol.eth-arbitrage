import { MoneyError, UnknownVenueError } from './errors.js';
import { assertFinite, usdToUnits } from './money.js';
import { TOKENS } from './tokens.js';
import type { Chain, ExecutionClass, Opportunity, VenueQuote } from './types.js';
import { VENUES, executionClassFor, type Venue } from './venues.js';

export interface ArbitrageConfig {
  notionalUsd: number;
  /** Inventory (CEX-leg) rebalancing cost in bps of notional. */
  rebalanceCostBps: number;
  /** Quotes older than this at `now` are excluded. */
  maxQuoteAgeMs: number;
  now: number;
  /** Venue registry (defaults to VENUES); pass a copy with fee overrides when needed. */
  venues?: readonly Venue[];
  /** Called for every fresh quote left out because it cannot be priced (see `quoteDefect`). */
  onInvalidQuote?: (quote: VenueQuote, reason: string) => void;
}

/** Ethereum DEX quotes only change once per 12 s block, so they may legitimately be older. */
export const DEFAULT_MAX_QUOTE_AGE_MS: Readonly<Record<Chain, number>> = {
  solana: 5_000,
  ethereum: 30_000,
};

export const DEFAULT_REBALANCE_COST_BPS = 2;

function resolveVenue(registry: readonly Venue[], chain: Chain, id: string): Venue {
  const venue = registry.find((v) => v.chain === chain && v.id === id);
  if (venue === undefined) throw new UnknownVenueError(chain, id);
  return venue;
}

function isPositiveFinite(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

/**
 * Why `quote` cannot be priced, or null when it can: prices must be finite and > 0, fee inputs finite.
 * (`price <= 0` alone lets NaN through, and a NaN net makes the opportunity sort inconsistent.)
 */
export function quoteDefect(quote: VenueQuote): string | null {
  if (!isPositiveFinite(quote.buyPrice)) return 'buyPrice must be a finite number > 0';
  if (!isPositiveFinite(quote.sellPrice)) return 'sellPrice must be a finite number > 0';
  if (!isPositiveFinite(quote.mid)) return 'mid must be a finite number > 0';
  if (!Number.isFinite(quote.fee.networkFeeUsd)) return 'fee.networkFeeUsd must be finite';
  if (!Number.isFinite(quote.fee.lpOrTakerBps)) return 'fee.lpOrTakerBps must be finite';
  return null;
}

function assertPriceable(quote: VenueQuote, leg: 'buy' | 'sell'): void {
  const defect = quoteDefect(quote);
  if (defect !== null) throw new MoneyError(`${leg} quote (${quote.venue}): ${defect}`);
}

export interface PairEvaluation {
  notionalUsd: number;
  rebalanceCostBps: number;
  executionClass: ExecutionClass;
  now: number;
}

/**
 * ARCHITECTURE §3.4 with an exact cost decomposition:
 *   baseBought = N / A.buyPrice,  grossOut = baseBought × B.sellPrice
 *   buyCost  = N − baseBought × A.mid          (LP/taker + impact on the buy leg)
 *   sellCost = baseBought × B.mid − grossOut   (LP/taker + impact on the sell leg)
 *   netUsd   = grossOut − N − networkFees − rebalance = baseBought × (B.mid − A.mid) − totalFees
 *   breakevenBps = totalFees / (baseBought × A.mid) × 1e4 → netUsd == 0 ⇔ midSpreadBps == breakevenBps
 */
export function evaluatePair(buy: VenueQuote, sell: VenueQuote, cfg: PairEvaluation): Opportunity {
  const n = cfg.notionalUsd;
  assertFinite(n, 'notionalUsd');
  if (n <= 0) throw new MoneyError('notionalUsd must be > 0');
  assertFinite(cfg.rebalanceCostBps, 'rebalanceCostBps');
  assertFinite(cfg.now, 'now');
  if (buy.chain !== sell.chain) throw new MoneyError('venues must be on the same chain');
  assertPriceable(buy, 'buy');
  assertPriceable(sell, 'sell');
  const baseBought = n / buy.buyPrice;
  const grossOut = baseBought * sell.sellPrice;
  const grossBps = (sell.sellPrice / buy.buyPrice - 1) * 10_000;
  const midSpreadBps = (sell.mid / buy.mid - 1) * 10_000;

  const buyCostUsd = n - baseBought * buy.mid;
  const sellValueAtMid = baseBought * sell.mid;
  const sellCostUsd = sellValueAtMid - grossOut;
  const buyLpOrTakerUsd = (n * buy.fee.lpOrTakerBps) / 10_000;
  const sellLpOrTakerUsd = (sellValueAtMid * sell.fee.lpOrTakerBps) / 10_000;
  const impactUsd = buyCostUsd + sellCostUsd - buyLpOrTakerUsd - sellLpOrTakerUsd;
  const buyNetworkFeeUsd = buy.fee.networkFeeUsd;
  const sellNetworkFeeUsd = sell.fee.networkFeeUsd;
  const rebalanceUsd = cfg.executionClass === 'inventory' ? (n * cfg.rebalanceCostBps) / 10_000 : 0;
  const totalUsd =
    buyLpOrTakerUsd +
    sellLpOrTakerUsd +
    buyNetworkFeeUsd +
    sellNetworkFeeUsd +
    impactUsd +
    rebalanceUsd;

  const netUsd = grossOut - n - buyNetworkFeeUsd - sellNetworkFeeUsd - rebalanceUsd;
  const netBps = (netUsd / n) * 10_000;
  const breakevenBps = (totalUsd / (baseBought * buy.mid)) * 10_000;

  return {
    buyVenue: buy.venue,
    sellVenue: sell.venue,
    chain: buy.chain,
    pair: buy.pair,
    notionalUsd: n,
    baseAmount: usdToUnits(n, TOKENS[buy.chain].base.decimals, buy.buyPrice),
    grossBps,
    midSpreadBps,
    netUsd,
    netBps,
    breakevenBps,
    fees: {
      buyLpOrTakerUsd,
      sellLpOrTakerUsd,
      buyNetworkFeeUsd,
      sellNetworkFeeUsd,
      impactUsd,
      rebalanceUsd,
      totalUsd,
    },
    executionClass: cfg.executionClass,
    ts: cfg.now,
    quoteAgeMs: cfg.now - Math.min(buy.ts, sell.ts),
  };
}

export function isFreshQuote(quote: VenueQuote, now: number, maxQuoteAgeMs: number): boolean {
  return now - quote.ts <= maxQuoteAgeMs && quote.ts <= now;
}

/**
 * All ordered venue pairs on the same chain over fresh quotes, sorted by netUsd descending.
 * Deterministic: ties are broken by pair key. A fresh quote that cannot be priced (non-finite or
 * non-positive price, non-finite fee) is left out and reported through `cfg.onInvalidQuote`, so one
 * bad quote costs its own pairs rather than the whole scan. An unknown venue still throws: that is a
 * registry mismatch, not bad market data.
 */
export function findOpportunities(
  quotes: readonly VenueQuote[],
  cfg: ArbitrageConfig,
): Opportunity[] {
  const registry = cfg.venues ?? VENUES;
  const fresh: VenueQuote[] = [];
  for (const q of quotes) {
    if (!isFreshQuote(q, cfg.now, cfg.maxQuoteAgeMs)) continue;
    const defect = quoteDefect(q);
    if (defect === null) fresh.push(q);
    else cfg.onInvalidQuote?.(q, defect);
  }
  const venueOf = new Map<VenueQuote, Venue>();
  for (const q of fresh) venueOf.set(q, resolveVenue(registry, q.chain, q.venue));
  const out: Opportunity[] = [];
  for (const buy of fresh) {
    for (const sell of fresh) {
      if (buy === sell || buy.chain !== sell.chain || buy.venue === sell.venue) continue;
      const buyVenue = venueOf.get(buy);
      const sellVenue = venueOf.get(sell);
      if (buyVenue === undefined || sellVenue === undefined) continue;
      out.push(
        evaluatePair(buy, sell, {
          notionalUsd: cfg.notionalUsd,
          rebalanceCostBps: cfg.rebalanceCostBps,
          executionClass: executionClassFor(buyVenue, sellVenue),
          now: cfg.now,
        }),
      );
    }
  }
  out.sort(
    (a, b) =>
      b.netUsd - a.netUsd ||
      `${a.buyVenue}>${a.sellVenue}`.localeCompare(`${b.buyVenue}>${b.sellVenue}`),
  );
  return out;
}

/** Rebalance cost (bps) implied by an opportunity's fee lines; 0 for atomic executions. */
export function impliedRebalanceCostBps(opp: Opportunity): number {
  return opp.executionClass === 'inventory'
    ? (opp.fees.rebalanceUsd / opp.notionalUsd) * 10_000
    : 0;
}
