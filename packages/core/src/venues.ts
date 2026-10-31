import { UnknownVenueError } from './errors.js';
import type { Chain, ExecutionClass, VenueKind } from './types.js';

export const SOLANA_VENUE_IDS = [
  'binance',
  'coinbase',
  'kraken',
  'raydium',
  'orca',
  'meteora',
  'jupiter',
] as const;
export const ETHEREUM_VENUE_IDS = [
  'binance',
  'coinbase',
  'kraken',
  'uniswap-v3-500',
  'uniswap-v3-3000',
  'sushiswap-v2',
  'curve-tricrypto',
] as const;
export const CEX_VENUE_IDS = ['binance', 'coinbase', 'kraken'] as const;

export type SolanaVenueId = (typeof SOLANA_VENUE_IDS)[number];
export type EthereumVenueId = (typeof ETHEREUM_VENUE_IDS)[number];
export type CexVenueId = (typeof CEX_VENUE_IDS)[number];
export type VenueId = SolanaVenueId | EthereumVenueId;

export const QUOTE_ASSETS = ['USDC', 'USDT', 'USD'] as const;
export type QuoteAsset = (typeof QUOTE_ASSETS)[number];

/** Venue identity is { id, chain }: CEX ids are shared across chains (same exchange, different pair). */
export interface Venue {
  id: VenueId;
  chain: Chain;
  kind: VenueKind;
  label: string;
  /** LP fee (DEX) or taker fee (CEX) in bps. Jupiter reports 0: its fees live inside outAmount. */
  feeBps: number;
  quoteAsset: QuoteAsset;
  /** Compute-unit limit (Solana) or gas units (Ethereum) of one swap; 0 for CEX venues. */
  txUnits: number;
  feeNote: string;
}

export const SOLANA_CU_LIMITS = {
  raydium: 60_000, // AMM v4
  orca: 180_000, // Whirlpool
  meteora: 180_000, // DLMM
  jupiter: 300_000, // multi-hop route
} as const;

export const ETHEREUM_GAS_UNITS = {
  'uniswap-v3-500': 130_000,
  'uniswap-v3-3000': 130_000,
  'sushiswap-v2': 110_000,
  'curve-tricrypto': 180_000,
} as const;

export const DEX_LP_FEE_BPS = {
  'uniswap-v3-500': 5,
  'uniswap-v3-3000': 30,
  'sushiswap-v2': 30,
  'curve-tricrypto': 4, // dynamic fee, default
  raydium: 25,
  orca: 30, // tickSpacing 64 tier
  meteora: 20,
  jupiter: 0,
} as const;

/**
 * Base-tier taker fees as of Oct 2026 (ARCHITECTURE §4); override per deployment with `withFeeOverrides`.
 * Coinbase and Kraken retail tiers make most DEX↔CEX spreads unprofitable, which the breakeven column shows.
 */
export const CEX_TAKER_FEE_BPS = {
  binance: 10,
  coinbase: 90,
  kraken: 80,
} as const;

export const CEX_QUOTE_ASSET: Readonly<Record<CexVenueId, QuoteAsset>> = {
  binance: 'USDT',
  coinbase: 'USD',
  kraken: 'USD',
};

const CEX_LABELS: Readonly<Record<CexVenueId, string>> = {
  binance: 'Binance',
  coinbase: 'Coinbase',
  kraken: 'Kraken',
};

function cexVenue(chain: Chain, id: CexVenueId): Venue {
  return {
    id,
    chain,
    kind: 'cex',
    label: CEX_LABELS[id],
    feeBps: CEX_TAKER_FEE_BPS[id],
    quoteAsset: CEX_QUOTE_ASSET[id],
    txUnits: 0,
    feeNote: 'taker fee, base tier',
  };
}

function dexVenue(
  chain: Chain,
  id: VenueId,
  label: string,
  feeBps: number,
  txUnits: number,
  feeNote: string,
): Venue {
  return { id, chain, kind: 'dex', label, feeBps, quoteAsset: 'USDC', txUnits, feeNote };
}

export const VENUES: readonly Venue[] = [
  ...CEX_VENUE_IDS.map((id) => cexVenue('solana', id)),
  dexVenue(
    'solana',
    'raydium',
    'Raydium AMM v4',
    DEX_LP_FEE_BPS.raydium,
    SOLANA_CU_LIMITS.raydium,
    'AMM v4 0.25 %',
  ),
  dexVenue(
    'solana',
    'orca',
    'Orca Whirlpool',
    DEX_LP_FEE_BPS.orca,
    SOLANA_CU_LIMITS.orca,
    'tickSpacing 64 tier',
  ),
  dexVenue(
    'solana',
    'meteora',
    'Meteora DLMM',
    DEX_LP_FEE_BPS.meteora,
    SOLANA_CU_LIMITS.meteora,
    'DLMM base fee',
  ),
  dexVenue(
    'solana',
    'jupiter',
    'Jupiter (aggregator)',
    DEX_LP_FEE_BPS.jupiter,
    SOLANA_CU_LIMITS.jupiter,
    'fees inside outAmount',
  ),
  ...CEX_VENUE_IDS.map((id) => cexVenue('ethereum', id)),
  dexVenue(
    'ethereum',
    'uniswap-v3-500',
    'Uniswap V3 0.05 %',
    DEX_LP_FEE_BPS['uniswap-v3-500'],
    ETHEREUM_GAS_UNITS['uniswap-v3-500'],
    'fee tier 500',
  ),
  dexVenue(
    'ethereum',
    'uniswap-v3-3000',
    'Uniswap V3 0.30 %',
    DEX_LP_FEE_BPS['uniswap-v3-3000'],
    ETHEREUM_GAS_UNITS['uniswap-v3-3000'],
    'fee tier 3000',
  ),
  dexVenue(
    'ethereum',
    'sushiswap-v2',
    'SushiSwap V2 (demo)',
    DEX_LP_FEE_BPS['sushiswap-v2'],
    ETHEREUM_GAS_UNITS['sushiswap-v2'],
    'thin liquidity',
  ),
  dexVenue(
    'ethereum',
    'curve-tricrypto',
    'Curve TricryptoUSDC',
    DEX_LP_FEE_BPS['curve-tricrypto'],
    ETHEREUM_GAS_UNITS['curve-tricrypto'],
    'dynamic fee, default',
  ),
];

export type VenueFeeOverrides = Readonly<Partial<Record<VenueId, number>>>;

export function venuesForChain(chain: Chain, overrides?: VenueFeeOverrides): Venue[] {
  const list = VENUES.filter((v) => v.chain === chain);
  return overrides === undefined ? list : withFeeOverrides(list, overrides);
}

export function findVenue(chain: Chain, id: string): Venue | undefined {
  return VENUES.find((v) => v.chain === chain && v.id === id);
}

export function getVenue(chain: Chain, id: string): Venue {
  const venue = findVenue(chain, id);
  if (venue === undefined) throw new UnknownVenueError(chain, id);
  return venue;
}

export function isVenueId(chain: Chain, id: string): id is VenueId {
  return findVenue(chain, id) !== undefined;
}

export function isDex(venue: Venue): boolean {
  return venue.kind === 'dex';
}

export function isCex(venue: Venue): boolean {
  return venue.kind === 'cex';
}

/** Copy of `venues` with `feeBps` replaced where an override is given (fees are deployment config). */
export function withFeeOverrides(venues: readonly Venue[], overrides: VenueFeeOverrides): Venue[] {
  return venues.map((v) => {
    const fee = overrides[v.id];
    return fee === undefined ? v : { ...v, feeBps: fee };
  });
}

export function executionClassFor(buy: Venue, sell: Venue): ExecutionClass {
  return buy.kind === 'dex' && sell.kind === 'dex' ? 'atomic' : 'inventory';
}

export const PAIR_KEY_SEPARATOR = '->';

/** Key of an ordered venue pair: `buyVenue->sellVenue`. */
export function pairKey(buyVenue: string, sellVenue: string): string {
  return `${buyVenue}${PAIR_KEY_SEPARATOR}${sellVenue}`;
}

export interface ParsedPairKey {
  buyVenue: string;
  sellVenue: string;
}

export function parsePairKey(key: string): ParsedPairKey | null {
  const idx = key.indexOf(PAIR_KEY_SEPARATOR);
  if (idx <= 0 || idx + PAIR_KEY_SEPARATOR.length >= key.length) return null;
  return { buyVenue: key.slice(0, idx), sellVenue: key.slice(idx + PAIR_KEY_SEPARATOR.length) };
}

export function venueKey(chain: Chain, id: string): string {
  return `${chain}:${id}`;
}
