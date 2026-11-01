import { SOL, USDC_SOLANA } from '@arb/core';
import { describe, expect, it } from 'vitest';
import { FeedParseError } from '../../errors.js';
import {
  activeIdForPrice,
  encodeLbPair,
  encodeSplTokenAccount,
  encodeWhirlpool,
  sqrtPriceX64,
} from './encoders.js';
import {
  LB_PAIR_ACTIVE_ID_OFFSET,
  LB_PAIR_BIN_STEP_OFFSET,
  WHIRLPOOL_SQRT_PRICE_OFFSET,
  decodeBase64Account,
  decodeLbPair,
  decodeSplTokenAmount,
  decodeWhirlpool,
  lbPairBaseFeeBps,
  lbPairPrice,
  readU128LE,
  vaultPrice,
  whirlpoolFeeBps,
  whirlpoolPrice,
} from './layouts.js';

// Synthetic fixtures: live RPC hosts are blocked in this sandbox (see encoders.ts).
describe('SPL token account', () => {
  it('reads the u64 amount at offset 64', () => {
    const data = encodeSplTokenAccount(123_456_789_012n, USDC_SOLANA.address, SOL.address);
    expect(decodeSplTokenAmount(data)).toBe(123_456_789_012n);
    expect(decodeSplTokenAmount(decodeBase64Account(Buffer.from(data).toString('base64')))).toBe(
      123_456_789_012n,
    );
    expect(() => decodeSplTokenAmount(new Uint8Array(10))).toThrow(FeedParseError);
  });

  it('derives a decimals-adjusted vault price', () => {
    // 1 000 SOL and 150 000 USDC in the vaults → 150 USDC per SOL
    expect(vaultPrice(1_000n * 10n ** 9n, 150_000n * 10n ** 6n, 9, 6)).toBeCloseTo(150, 9);
    expect(() => vaultPrice(0n, 1n, 9, 6)).toThrow(FeedParseError);
  });
});

describe('Orca Whirlpool', () => {
  it('decodes sqrtPrice (offset 65), fee rate, tick spacing and mints', () => {
    const sqrtPrice = sqrtPriceX64(150, SOL.decimals, USDC_SOLANA.decimals);
    const data = encodeWhirlpool({
      sqrtPrice,
      feeRate: 400,
      tickSpacing: 4,
      liquidity: 10n ** 20n,
      tickCurrentIndex: -19_000,
      tokenMintA: SOL.address,
      tokenMintB: USDC_SOLANA.address,
    });
    expect(readU128LE(data, WHIRLPOOL_SQRT_PRICE_OFFSET)).toBe(sqrtPrice);
    const state = decodeWhirlpool(data);
    expect(state).toMatchObject({
      sqrtPrice,
      feeRate: 400,
      tickSpacing: 4,
      liquidity: 10n ** 20n,
      tickCurrentIndex: -19_000,
      tokenMintA: SOL.address,
      tokenMintB: USDC_SOLANA.address,
    });
    expect(whirlpoolPrice(state.sqrtPrice, SOL.decimals, USDC_SOLANA.decimals)).toBeCloseTo(150, 6);
    expect(whirlpoolFeeBps(400)).toBe(4);
    expect(whirlpoolFeeBps(3000)).toBe(30);
  });

  it('matches the Q64.64 definition on a hand-computed value', () => {
    // sqrtPrice = 2^64 means a raw price of exactly 1 → with 9/6 decimals that is 1e3 USDC per SOL
    expect(whirlpoolPrice(1n << 64n, 9, 6)).toBeCloseTo(1_000, 9);
    expect(whirlpoolPrice(1n << 63n, 6, 6)).toBeCloseTo(0.25, 12);
    expect(() => whirlpoolPrice(0n, 9, 6)).toThrow(FeedParseError);
  });

  it('rejects wrong discriminators and short buffers', () => {
    const data = encodeWhirlpool({
      sqrtPrice: 1n << 64n,
      feeRate: 400,
      tickSpacing: 4,
      tokenMintA: SOL.address,
      tokenMintB: USDC_SOLANA.address,
    });
    data[0] = 0;
    expect(() => decodeWhirlpool(data)).toThrow(FeedParseError);
    expect(() => decodeWhirlpool(new Uint8Array(100))).toThrow(FeedParseError);
  });
});

describe('Meteora LbPair', () => {
  it('decodes activeId (offset 76), binStep (offset 80), base factor and mints', () => {
    const activeId = activeIdForPrice(150, 20, SOL.decimals, USDC_SOLANA.decimals);
    const data = encodeLbPair({
      activeId,
      binStep: 20,
      baseFactor: 10_000,
      tokenXMint: SOL.address,
      tokenYMint: USDC_SOLANA.address,
    });
    expect(new DataView(data.buffer).getInt32(LB_PAIR_ACTIVE_ID_OFFSET, true)).toBe(activeId);
    expect(new DataView(data.buffer).getUint16(LB_PAIR_BIN_STEP_OFFSET, true)).toBe(20);
    const state = decodeLbPair(data);
    expect(state).toEqual({
      activeId,
      binStep: 20,
      baseFactor: 10_000,
      baseFeePowerFactor: 0,
      tokenXMint: SOL.address,
      tokenYMint: USDC_SOLANA.address,
    });
    const price = lbPairPrice(state.activeId, state.binStep, SOL.decimals, USDC_SOLANA.decimals);
    expect(price).toBeCloseTo(1.002 ** activeId * 1_000, 9);
    expect(Math.abs(price / 150 - 1)).toBeLessThan(0.002); // within one bin
    expect(lbPairBaseFeeBps(10_000, 20, 0)).toBe(20); // 0.20 %
    expect(lbPairBaseFeeBps(5_000, 10, 0)).toBe(5);
    expect(lbPairBaseFeeBps(1_000, 20, 1)).toBe(20);
  });

  it('handles negative ids and rejects bad discriminators', () => {
    expect(lbPairPrice(-100, 100, 6, 6)).toBeCloseTo(1.01 ** -100, 12);
    expect(() => lbPairPrice(1, 0, 6, 6)).toThrow(FeedParseError);
    const data = encodeLbPair({
      activeId: 1,
      binStep: 1,
      baseFactor: 1,
      tokenXMint: SOL.address,
      tokenYMint: USDC_SOLANA.address,
    });
    data[7] = 99;
    expect(() => decodeLbPair(data)).toThrow(FeedParseError);
    expect(() => decodeLbPair(data.subarray(0, 50))).toThrow(FeedParseError);
  });
});
