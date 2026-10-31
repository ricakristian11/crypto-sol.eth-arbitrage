import { MoneyError } from './errors.js';
import { cexFillPrice, constantProductOut, virtualReservesFromTvl, type CexDepth } from './fees.js';
import { assertFinite, bigintToUsd, parseUnits } from './money.js';
import type { Chain, Pair, QuoteSource, VenueQuote } from './types.js';

export interface QuoteMeta {
  venue: string;
  chain: Chain;
  pair: Pair;
  ts: number;
  source: QuoteSource;
  latencyMs?: number;
}

export interface CexTick {
  bid: number;
  ask: number;
  last?: number;
}

export interface DexDecimals {
  base: number;
  quote: number;
}

function finish(
  meta: QuoteMeta,
  prices: { buyPrice: number; sellPrice: number; mid: number; bid?: number; ask?: number },
  fee: { lpOrTakerBps: number; networkFeeUsd: number; impactBps: number },
): VenueQuote {
  const quote: VenueQuote = {
    venue: meta.venue,
    chain: meta.chain,
    pair: meta.pair,
    buyPrice: prices.buyPrice,
    sellPrice: prices.sellPrice,
    mid: prices.mid,
    fee,
    source: meta.source,
    ts: meta.ts,
  };
  if (prices.bid !== undefined) quote.bid = prices.bid;
  if (prices.ask !== undefined) quote.ask = prices.ask;
  if (meta.latencyMs !== undefined) quote.latencyMs = meta.latencyMs;
  return quote;
}

/**
 * CEX quote: buy at the ask (plus slippage) with the taker fee on top; sell at the bid (minus slippage)
 * minus the taker fee. A market buy of `notional` delivers `notional × (1 − f) / ask` base (the fee is
 * taken from the quote spent or from the base received, which is the same thing), so the effective buy
 * price is `ask / (1 − f)`, not `ask × (1 + f)`; the sell side is exactly `bid × (1 − f)`.
 * `impactBps` = half-spread + slippage, averaged over both sides.
 */
export function quoteFromCexTick(
  tick: CexTick,
  notionalUsd: number,
  takerFeeBps: number,
  depth: CexDepth,
  meta: QuoteMeta,
): VenueQuote {
  assertFinite(tick.bid, 'bid');
  assertFinite(tick.ask, 'ask');
  if (tick.bid <= 0 || tick.ask <= 0 || tick.ask < tick.bid)
    throw new MoneyError('invalid bid/ask');
  const mid = (tick.bid + tick.ask) / 2;
  const buyFill = cexFillPrice('buy', tick.ask, notionalUsd, depth);
  const sellFill = cexFillPrice('sell', tick.bid, notionalUsd, depth);
  const feeFraction = takerFeeBps / 10_000;
  if (feeFraction >= 1) throw new MoneyError('taker fee must be below 100 %');
  const buyPrice = buyFill.price / (1 - feeFraction);
  const sellPrice = sellFill.price * (1 - feeFraction);
  const impactBps = ((buyFill.price / mid - 1 + (1 - sellFill.price / mid)) / 2) * 10_000;
  return finish(
    meta,
    { buyPrice, sellPrice, mid, bid: tick.bid, ask: tick.ask },
    { lpOrTakerBps: takerFeeBps, networkFeeUsd: 0, impactBps },
  );
}

/** Impact of a fee-on-input swap, with the fee effect removed: buy side. */
function buyImpactBps(buyPrice: number, mid: number, feeBps: number): number {
  return ((buyPrice * (1 - feeBps / 10_000)) / mid - 1) * 10_000;
}

/** Impact of a fee-on-input swap, with the fee effect removed: sell side. */
function sellImpactBps(sellPrice: number, mid: number, feeBps: number): number {
  return (1 - sellPrice / (1 - feeBps / 10_000) / mid) * 10_000;
}

export interface DexMidOptions {
  /**
   * Fee actually charged by the pool/route when it differs from the reported `lpFeeBps`. Jupiter reports
   * 0 bps at venue level while the route's LP fees are inside `outAmount`: the impact figure carries them.
   */
  chargedFeeBps?: number;
}

/**
 * DEX quote from a pool mid and TVL using constant-product impact on virtual reserves (ARCHITECTURE §3.3).
 */
export function quoteFromDexMid(
  mid: number,
  tvlUsd: number,
  lpFeeBps: number,
  notionalUsd: number,
  networkFeeUsd: number,
  decimals: DexDecimals,
  meta: QuoteMeta,
  options: DexMidOptions = {},
): VenueQuote {
  assertFinite(mid, 'mid');
  assertFinite(notionalUsd, 'notionalUsd');
  if (mid <= 0 || notionalUsd <= 0) throw new MoneyError('mid and notional must be > 0');
  const charged = options.chargedFeeBps ?? lpFeeBps;
  const reserves = virtualReservesFromTvl(tvlUsd, mid, decimals.base, decimals.quote);
  const quoteIn = parseUnits(notionalUsd, decimals.quote);
  const baseOut = constantProductOut(reserves.quote, reserves.base, quoteIn, charged);
  const baseIn = parseUnits(notionalUsd / mid, decimals.base);
  const quoteOut = constantProductOut(reserves.base, reserves.quote, baseIn, charged);
  if (baseOut <= 0n || quoteOut <= 0n) throw new MoneyError('notional too small for pool decimals');
  const buyPrice = notionalUsd / bigintToUsd(baseOut, decimals.base, 1);
  const sellPrice =
    bigintToUsd(quoteOut, decimals.quote, 1) / bigintToUsd(baseIn, decimals.base, 1);
  const impactBps =
    (buyImpactBps(buyPrice, mid, lpFeeBps) + sellImpactBps(sellPrice, mid, lpFeeBps)) / 2;
  return finish(
    meta,
    { buyPrice, sellPrice, mid },
    { lpOrTakerBps: lpFeeBps, networkFeeUsd, impactBps },
  );
}

export interface DexAmounts {
  /** Quote units spent to buy. */
  amountInBuy: bigint;
  /** Base units received when buying. */
  amountOutBuy: bigint;
  /** Base units spent to sell. */
  amountInSell: bigint;
  /** Quote units received when selling. */
  amountOutSell: bigint;
  /** Pool mid if known; otherwise derived from the fee-stripped effective prices. */
  mid?: number;
}

/** DEX quote from real quoter / Jupiter amounts: effective prices straight from the amounts. */
export function quoteFromDexAmounts(
  amounts: DexAmounts,
  decimals: DexDecimals,
  networkFeeUsd: number,
  lpFeeBps: number,
  meta: QuoteMeta,
): VenueQuote {
  if (
    amounts.amountInBuy <= 0n ||
    amounts.amountOutBuy <= 0n ||
    amounts.amountInSell <= 0n ||
    amounts.amountOutSell <= 0n
  ) {
    throw new MoneyError('quoter amounts must be > 0');
  }
  const buyPrice =
    bigintToUsd(amounts.amountInBuy, decimals.quote, 1) /
    bigintToUsd(amounts.amountOutBuy, decimals.base, 1);
  const sellPrice =
    bigintToUsd(amounts.amountOutSell, decimals.quote, 1) /
    bigintToUsd(amounts.amountInSell, decimals.base, 1);
  const feeFactor = 1 - lpFeeBps / 10_000;
  const mid = amounts.mid ?? (buyPrice * feeFactor + sellPrice / feeFactor) / 2;
  if (!Number.isFinite(mid) || mid <= 0) throw new MoneyError('invalid mid');
  const impactBps =
    (buyImpactBps(buyPrice, mid, lpFeeBps) + sellImpactBps(sellPrice, mid, lpFeeBps)) / 2;
  return finish(
    meta,
    { buyPrice, sellPrice, mid },
    { lpOrTakerBps: lpFeeBps, networkFeeUsd, impactBps },
  );
}

/** Median of the venue mids in a snapshot: a chain-level reference price. */
export function referenceMid(quotes: readonly VenueQuote[]): number | null {
  const mids = quotes.map((q) => q.mid).filter((m) => Number.isFinite(m) && m > 0);
  if (mids.length === 0) return null;
  mids.sort((a, b) => a - b);
  const k = Math.floor(mids.length / 2);
  const hi = mids[k];
  const lo = mids[k - 1];
  if (hi === undefined) return null;
  return mids.length % 2 === 1 || lo === undefined ? hi : (lo + hi) / 2;
}
