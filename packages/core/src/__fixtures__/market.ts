/**
 * Hand-built market data for tests. Prices are chosen so expectations can be computed by hand:
 * `quote()` applies the fee and impact multiplicatively, so with feeBps = impactBps = 0 the effective
 * prices equal the mid and a venue pair's gross spread equals its mid spread.
 */
import { evaluatePair } from '../arbitrage.js';
import type { Chain, MarketSnapshot, Opportunity, VenueQuote } from '../types.js';
import { executionClassFor, getVenue } from '../venues.js';
import { pairForChain } from '../tokens.js';

export interface QuoteSpec {
  chain?: Chain;
  ts?: number;
  /** LP/taker fee in bps; defaults to the registry fee of the venue. */
  feeBps?: number;
  impactBps?: number;
  networkFeeUsd?: number;
  source?: VenueQuote['source'];
}

export function quote(venue: string, mid: number, spec: QuoteSpec = {}): VenueQuote {
  const chain = spec.chain ?? 'solana';
  const feeBps = spec.feeBps ?? getVenue(chain, venue).feeBps;
  const impactBps = spec.impactBps ?? 0;
  const cost = (feeBps + impactBps) / 10_000;
  return {
    venue,
    chain,
    pair: pairForChain(chain),
    buyPrice: mid * (1 + cost),
    sellPrice: mid * (1 - cost),
    mid,
    fee: { lpOrTakerBps: feeBps, networkFeeUsd: spec.networkFeeUsd ?? 0, impactBps },
    source: spec.source ?? 'simulated',
    ts: spec.ts ?? 0,
  };
}

export function snapshot(
  ts: number,
  quotes: VenueQuote[],
  chain: Chain = 'solana',
): MarketSnapshot {
  return { chain, ts, quotes: quotes.map((q) => ({ ...q, ts: q.ts === 0 ? ts : q.ts })) };
}

export interface OppSpec {
  notionalUsd?: number;
  rebalanceCostBps?: number;
  now?: number;
}

/** Opportunity for buy → sell with the execution class taken from the venue registry. */
export function opportunity(buy: VenueQuote, sell: VenueQuote, spec: OppSpec = {}): Opportunity {
  const executionClass = executionClassFor(
    getVenue(buy.chain, buy.venue),
    getVenue(sell.chain, sell.venue),
  );
  return evaluatePair(buy, sell, {
    notionalUsd: spec.notionalUsd ?? 1_000,
    rebalanceCostBps: spec.rebalanceCostBps ?? 2,
    executionClass,
    now: spec.now ?? Math.max(buy.ts, sell.ts),
  });
}
