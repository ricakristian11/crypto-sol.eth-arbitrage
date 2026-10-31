import { describe, expect, it } from 'vitest';
import { UnknownVenueError } from './errors.js';
import {
  ETHEREUM_BLOCK_TIME_MS,
  PAIR_BY_CHAIN,
  SOL,
  SOLANA_BASE_FEE_LAMPORTS,
  TOKENS,
  USDC_ETHEREUM,
  USDC_SOLANA,
  WETH,
  baseDecimals,
  pairForChain,
  quoteDecimals,
} from './tokens.js';
import {
  CEX_TAKER_FEE_BPS,
  ETHEREUM_VENUE_IDS,
  SOLANA_VENUE_IDS,
  VENUES,
  executionClassFor,
  findVenue,
  getVenue,
  isCex,
  isDex,
  isVenueId,
  pairKey,
  parsePairKey,
  venueKey,
  venuesForChain,
  withFeeOverrides,
} from './venues.js';

describe('tokens', () => {
  it('encodes the verified mints, addresses and decimals', () => {
    expect(SOL.address).toBe('So11111111111111111111111111111111111111112');
    expect(SOL.decimals).toBe(9);
    expect(USDC_SOLANA.address).toBe('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');
    expect(USDC_SOLANA.decimals).toBe(6);
    expect(WETH.address).toBe('0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2');
    expect(WETH.decimals).toBe(18);
    expect(USDC_ETHEREUM.address).toBe('0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48');
    expect(USDC_ETHEREUM.decimals).toBe(6);
    expect(TOKENS.solana.base).toBe(SOL);
    expect(TOKENS.ethereum.quote).toBe(USDC_ETHEREUM);
    expect(SOLANA_BASE_FEE_LAMPORTS).toBe(5_000n);
    expect(ETHEREUM_BLOCK_TIME_MS).toBe(12_000);
    expect(baseDecimals('ethereum')).toBe(18);
    expect(quoteDecimals('solana')).toBe(6);
    expect(pairForChain('solana')).toBe('SOL/USDC');
    expect(PAIR_BY_CHAIN.ethereum).toBe('ETH/USDC');
  });
});

describe('venues registry', () => {
  it('lists the venues per chain with the expected fees and units', () => {
    const sol = venuesForChain('solana');
    const eth = venuesForChain('ethereum');
    expect(sol.map((v) => v.id)).toEqual([...SOLANA_VENUE_IDS]);
    expect(eth.map((v) => v.id)).toEqual([...ETHEREUM_VENUE_IDS]);
    expect(VENUES).toHaveLength(14);
    expect(getVenue('solana', 'raydium')).toMatchObject({
      kind: 'dex',
      feeBps: 25,
      txUnits: 60_000,
    });
    expect(getVenue('solana', 'orca')).toMatchObject({ feeBps: 30, txUnits: 180_000 });
    expect(getVenue('solana', 'meteora')).toMatchObject({ feeBps: 20, txUnits: 180_000 });
    expect(getVenue('solana', 'jupiter')).toMatchObject({ feeBps: 0, txUnits: 300_000 });
    expect(getVenue('ethereum', 'uniswap-v3-500')).toMatchObject({ feeBps: 5, txUnits: 130_000 });
    expect(getVenue('ethereum', 'uniswap-v3-3000')).toMatchObject({ feeBps: 30, txUnits: 130_000 });
    expect(getVenue('ethereum', 'sushiswap-v2')).toMatchObject({ feeBps: 30, txUnits: 110_000 });
    expect(getVenue('ethereum', 'curve-tricrypto')).toMatchObject({ feeBps: 4, txUnits: 180_000 });
    expect(CEX_TAKER_FEE_BPS.binance).toBe(10);
    expect(getVenue('solana', 'binance')).toMatchObject({
      kind: 'cex',
      quoteAsset: 'USDT',
      txUnits: 0,
    });
    expect(getVenue('ethereum', 'coinbase').quoteAsset).toBe('USD');
    expect(getVenue('ethereum', 'kraken').quoteAsset).toBe('USD');
  });

  it('venue identity is { id, chain }: CEX ids exist on both chains', () => {
    expect(getVenue('solana', 'binance').chain).toBe('solana');
    expect(getVenue('ethereum', 'binance').chain).toBe('ethereum');
    expect(findVenue('ethereum', 'raydium')).toBeUndefined();
    expect(() => getVenue('ethereum', 'raydium')).toThrow(UnknownVenueError);
    expect(isVenueId('solana', 'orca')).toBe(true);
    expect(isVenueId('ethereum', 'orca')).toBe(false);
  });

  it('classifies kinds and execution classes', () => {
    expect(isDex(getVenue('solana', 'orca'))).toBe(true);
    expect(isCex(getVenue('solana', 'orca'))).toBe(false);
    expect(isCex(getVenue('solana', 'kraken'))).toBe(true);
    expect(executionClassFor(getVenue('solana', 'orca'), getVenue('solana', 'raydium'))).toBe(
      'atomic',
    );
    expect(executionClassFor(getVenue('solana', 'orca'), getVenue('solana', 'binance'))).toBe(
      'inventory',
    );
    expect(executionClassFor(getVenue('solana', 'binance'), getVenue('solana', 'kraken'))).toBe(
      'inventory',
    );
  });

  it('applies fee overrides without mutating the registry', () => {
    const custom = venuesForChain('solana', { binance: 7.5, meteora: 10 });
    expect(custom.find((v) => v.id === 'binance')?.feeBps).toBe(7.5);
    expect(custom.find((v) => v.id === 'meteora')?.feeBps).toBe(10);
    expect(getVenue('solana', 'binance').feeBps).toBe(10);
    expect(withFeeOverrides(VENUES, {}).map((v) => v.feeBps)).toEqual(VENUES.map((v) => v.feeBps));
  });

  it('builds and parses keys', () => {
    expect(pairKey('binance', 'raydium')).toBe('binance->raydium');
    expect(parsePairKey('binance->raydium')).toEqual({ buyVenue: 'binance', sellVenue: 'raydium' });
    expect(parsePairKey('uniswap-v3-500->curve-tricrypto')).toEqual({
      buyVenue: 'uniswap-v3-500',
      sellVenue: 'curve-tricrypto',
    });
    expect(parsePairKey('nonsense')).toBeNull();
    expect(parsePairKey('->x')).toBeNull();
    expect(parsePairKey('x->')).toBeNull();
    expect(venueKey('solana', 'orca')).toBe('solana:orca');
  });
});
