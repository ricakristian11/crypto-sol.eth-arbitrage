import type { Chain, Pair } from './types.js';

export interface TokenInfo {
  symbol: string;
  chain: Chain;
  /** Mint (Solana) or contract address (Ethereum). */
  address: string;
  decimals: number;
}

export const SOL: TokenInfo = {
  symbol: 'SOL',
  chain: 'solana',
  address: 'So11111111111111111111111111111111111111112',
  decimals: 9,
};

export const USDC_SOLANA: TokenInfo = {
  symbol: 'USDC',
  chain: 'solana',
  address: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
  decimals: 6,
};

export const WETH: TokenInfo = {
  symbol: 'WETH',
  chain: 'ethereum',
  address: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2',
  decimals: 18,
};

export const USDC_ETHEREUM: TokenInfo = {
  symbol: 'USDC',
  chain: 'ethereum',
  address: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
  decimals: 6,
};

export interface ChainTokens {
  base: TokenInfo;
  quote: TokenInfo;
}

export const TOKENS: Readonly<Record<Chain, ChainTokens>> = {
  solana: { base: SOL, quote: USDC_SOLANA },
  ethereum: { base: WETH, quote: USDC_ETHEREUM },
};

export const PAIR_BY_CHAIN: Readonly<Record<Chain, Pair>> = {
  solana: 'SOL/USDC',
  ethereum: 'ETH/USDC',
};

export const LAMPORTS_PER_SOL = 1_000_000_000n;
export const MICRO_LAMPORTS_PER_LAMPORT = 1_000_000n;
export const WEI_PER_ETH = 1_000_000_000_000_000_000n;
export const WEI_PER_GWEI = 1_000_000_000n;

/** Solana base fee per signature. */
export const SOLANA_BASE_FEE_LAMPORTS = 5_000n;
/** Solana slot time: DEX pool state can change this often. */
export const SOLANA_SLOT_TIME_MS = 400;
/** Ethereum block time: DEX pool state changes once per block. */
export const ETHEREUM_BLOCK_TIME_MS = 12_000;

export function baseDecimals(chain: Chain): number {
  return TOKENS[chain].base.decimals;
}

export function quoteDecimals(chain: Chain): number {
  return TOKENS[chain].quote.decimals;
}

export function pairForChain(chain: Chain): Pair {
  return PAIR_BY_CHAIN[chain];
}
