/**
 * Display metadata for venues. The dashboard may only import `@arb/core/wire` at runtime, which
 * exports venue ids (as a zod enum) but not the registry, so labels, kinds and quote assets are
 * mirrored here from `packages/core/src/venues.ts`. Unknown ids fall back to the raw id.
 */
import type { Chain } from '@arb/core/wire';
import { VenueIdSchema } from '@arb/core/wire';

export type VenueKind = 'cex' | 'dex';
export type QuoteAsset = 'USDC' | 'USDT' | 'USD';

interface VenueMeta {
  label: string;
  kind: VenueKind;
  quoteAsset: QuoteAsset;
}

const META: Readonly<Record<string, VenueMeta>> = {
  binance: { label: 'Binance', kind: 'cex', quoteAsset: 'USDT' },
  coinbase: { label: 'Coinbase', kind: 'cex', quoteAsset: 'USD' },
  kraken: { label: 'Kraken', kind: 'cex', quoteAsset: 'USD' },
  raydium: { label: 'Raydium AMM v4', kind: 'dex', quoteAsset: 'USDC' },
  orca: { label: 'Orca Whirlpool', kind: 'dex', quoteAsset: 'USDC' },
  meteora: { label: 'Meteora DLMM', kind: 'dex', quoteAsset: 'USDC' },
  jupiter: { label: 'Jupiter (aggregator)', kind: 'dex', quoteAsset: 'USDC' },
  'uniswap-v3-500': { label: 'Uniswap V3 0.05 %', kind: 'dex', quoteAsset: 'USDC' },
  'uniswap-v3-3000': { label: 'Uniswap V3 0.30 %', kind: 'dex', quoteAsset: 'USDC' },
  'sushiswap-v2': { label: 'SushiSwap V2 (demo)', kind: 'dex', quoteAsset: 'USDC' },
  'curve-tricrypto': { label: 'Curve TricryptoUSDC', kind: 'dex', quoteAsset: 'USDC' },
};

/** Known venue ids in registry order (used to order tables). */
export const KNOWN_VENUE_IDS: readonly string[] = VenueIdSchema.options;

/** Per-chain registry order (mirrors SOLANA_VENUE_IDS / ETHEREUM_VENUE_IDS in core). */
const CHAIN_VENUES: Readonly<Record<Chain, readonly string[]>> = {
  solana: ['binance', 'coinbase', 'kraken', 'raydium', 'orca', 'meteora', 'jupiter'],
  ethereum: [
    'binance',
    'coinbase',
    'kraken',
    'uniswap-v3-500',
    'uniswap-v3-3000',
    'sushiswap-v2',
    'curve-tricrypto',
  ],
};

export function venueLabel(id: string): string {
  return META[id]?.label ?? id;
}

export function venueKind(id: string): VenueKind {
  return META[id]?.kind ?? 'dex';
}

export function venueQuoteAsset(id: string): QuoteAsset {
  return META[id]?.quoteAsset ?? 'USDC';
}

export function venueOrder(id: string): number {
  const i = KNOWN_VENUE_IDS.indexOf(id);
  return i === -1 ? KNOWN_VENUE_IDS.length : i;
}

export function sortVenueIds(ids: Iterable<string>): string[] {
  return [...ids].sort((a, b) => venueOrder(a) - venueOrder(b) || a.localeCompare(b));
}

export function baseSymbol(chain: Chain): string {
  return chain === 'solana' ? 'SOL' : 'ETH';
}

/** SOL has 9 decimals (lamports), WETH 18 (wei). */
export function baseDecimals(chain: Chain): number {
  return chain === 'solana' ? 9 : 18;
}

/** Quote balances are USDC-denominated (6 decimals) on both chains. */
export function quoteDecimals(_chain: Chain): number {
  return 6;
}

export function chainLabel(chain: Chain): string {
  return chain === 'solana' ? 'Solana' : 'Ethereum';
}

export function pairLabel(chain: Chain): string {
  return chain === 'solana' ? 'SOL/USDC' : 'ETH/USDC';
}

/**
 * Series colour slot for a venue on a chain: fixed by registry position, never by rank in the
 * current list, so filtering or a missing feed never repaints the survivors. Each chain has at
 * most 7 venues, which fits the 8-slot categorical palette without cycling.
 */
export function venueSeriesSlot(chain: Chain, id: string): number {
  const i = CHAIN_VENUES[chain].indexOf(id);
  return i === -1 ? 8 : i + 1;
}

export function venueSeriesVar(chain: Chain, id: string): string {
  return `var(--series-${String(venueSeriesSlot(chain, id))})`;
}
