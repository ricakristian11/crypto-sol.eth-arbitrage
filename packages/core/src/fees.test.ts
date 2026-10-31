import { describe, expect, it } from 'vitest';
import { MoneyError } from './errors.js';
import {
  cexFillPrice,
  constantProductOut,
  ethereumNetworkFeeWei,
  gweiToWei,
  lamportsToUsd,
  networkFeeUsdFor,
  priceImpactBps,
  solToLamports,
  solanaNetworkFeeLamports,
  unitsOf,
  virtualReservesFromTvl,
  weiToUsd,
} from './fees.js';
import { getVenue } from './venues.js';

describe('solana network fee', () => {
  it('is signatures × 5000 + ceil(cuLimit × cuPrice / 1e6) + tip', () => {
    expect(
      solanaNetworkFeeLamports({ signatures: 1, cuLimit: 60_000, cuPriceMicroLamports: 0n }),
    ).toBe(5_000n);
    // 180_000 × 20_000 / 1e6 = 3_600 lamports exactly
    expect(
      solanaNetworkFeeLamports({ signatures: 1, cuLimit: 180_000, cuPriceMicroLamports: 20_000n }),
    ).toBe(8_600n);
    // ceil: 300_000 × 1 / 1e6 = 0.3 → 1
    expect(
      solanaNetworkFeeLamports({ signatures: 2, cuLimit: 300_000, cuPriceMicroLamports: 1n }),
    ).toBe(10_001n);
    expect(
      solanaNetworkFeeLamports({
        signatures: 1,
        cuLimit: 60_000,
        cuPriceMicroLamports: 1_000_000n,
        jitoTipLamports: 10_000n,
      }),
    ).toBe(5_000n + 60_000n + 10_000n);
    expect(() =>
      solanaNetworkFeeLamports({ signatures: -1, cuLimit: 1, cuPriceMicroLamports: 1n }),
    ).toThrow(MoneyError);
    expect(() =>
      solanaNetworkFeeLamports({ signatures: 1, cuLimit: 1, cuPriceMicroLamports: -1n }),
    ).toThrow(MoneyError);
  });

  it('converts lamports to USD at the SOL mid', () => {
    expect(lamportsToUsd(1_000_000_000n, 150)).toBe(150);
    expect(lamportsToUsd(8_600n, 150)).toBeCloseTo(0.00129, 6);
    expect(solToLamports(1.5)).toBe(1_500_000_000n);
  });
});

describe('ethereum network fee', () => {
  it('is gasUnits × (baseFee + priorityFee)', () => {
    const fee = ethereumNetworkFeeWei({
      gasUnits: 130_000,
      baseFeePerGas: gweiToWei(2),
      priorityFeePerGas: gweiToWei(0.5),
    });
    expect(fee).toBe(130_000n * 2_500_000_000n);
    expect(weiToUsd(fee, 3_000)).toBeCloseTo(0.975, 9);
    expect(gweiToWei(0.01)).toBe(10_000_000n);
    expect(() =>
      ethereumNetworkFeeWei({ gasUnits: 1.5, baseFeePerGas: 1n, priorityFeePerGas: 1n }),
    ).toThrow(MoneyError);
    expect(() =>
      ethereumNetworkFeeWei({ gasUnits: 1, baseFeePerGas: -1n, priorityFeePerGas: 1n }),
    ).toThrow(MoneyError);
  });

  it('networkFeeUsdFor dispatches on venue kind and chain', () => {
    const solFee = {
      chain: 'solana',
      ts: 0,
      cuPriceMicroLamports: 20_000n,
      baseFeeLamports: 5_000n,
      jitoTipLamports: 0n,
    } as const;
    expect(networkFeeUsdFor(getVenue('solana', 'binance'), solFee, 150)).toBe(0);
    expect(networkFeeUsdFor(getVenue('solana', 'orca'), solFee, 150)).toBeCloseTo(
      (8_600 / 1e9) * 150,
      12,
    );
    const ethFee = {
      chain: 'ethereum',
      ts: 0,
      baseFeePerGasWei: gweiToWei(2),
      priorityFeePerGasWei: gweiToWei(0.5),
    } as const;
    expect(networkFeeUsdFor(getVenue('ethereum', 'uniswap-v3-500'), ethFee, 3_000)).toBeCloseTo(
      0.975,
      9,
    );
    expect(() => networkFeeUsdFor(getVenue('ethereum', 'uniswap-v3-500'), solFee, 3_000)).toThrow(
      MoneyError,
    );
  });
});

describe('constant product', () => {
  it('matches out = y·Δx(1−f) / (x + Δx(1−f))', () => {
    // x = 1e12, y = 1e12, Δx = 1e9, f = 30 bps → Δx(1-f) = 997_000_000
    const out = constantProductOut(1_000_000_000_000n, 1_000_000_000_000n, 1_000_000_000n, 30);
    const expected = (1_000_000_000_000n * 997_000_000n) / (1_000_000_000_000n + 997_000_000n);
    expect(out).toBe(expected);
    expect(constantProductOut(10n, 10n, 0n, 0)).toBe(0n);
    expect(constantProductOut(1_000n, 1_000n, 1_000n, 0)).toBe(500n);
  });

  it('supports fractional fees and guards inputs', () => {
    const a = constantProductOut(10n ** 15n, 10n ** 15n, 10n ** 12n, 2.5);
    const b = constantProductOut(10n ** 15n, 10n ** 15n, 10n ** 12n, 0);
    expect(a).toBeLessThan(b);
    expect(() => constantProductOut(0n, 1n, 1n, 0)).toThrow(MoneyError);
    expect(() => constantProductOut(1n, 1n, -1n, 0)).toThrow(MoneyError);
    expect(() => constantProductOut(1n, 1n, 1n, 10_000)).toThrow(MoneyError);
  });

  it('virtual reserves split TVL in half at mid', () => {
    const r = virtualReservesFromTvl(1_000_000, 150, 9, 6);
    expect(r.quote).toBe(500_000_000_000n);
    expect(r.base).toBe(3_333_333_333_333n);
    expect(() => virtualReservesFromTvl(0, 150, 9, 6)).toThrow(MoneyError);
    expect(() => virtualReservesFromTvl(1e-9, 150, 0, 0)).toThrow(MoneyError);
    expect(unitsOf('solana', 'base')).toBe(1_000_000_000n);
  });
});

describe('price impact and CEX fills', () => {
  it('measures impact in bps', () => {
    expect(priceImpactBps(100, 101)).toBeCloseTo(100, 9);
    expect(priceImpactBps(100, 99.5)).toBeCloseTo(50, 9);
    expect(() => priceImpactBps(0, 1)).toThrow(MoneyError);
  });

  it('applies slippage only beyond the top of book', () => {
    const depth = { topOfBookUsd: 10_000, slippageBpsPer10k: 5 };
    expect(cexFillPrice('buy', 100, 5_000, depth)).toEqual({ price: 100, slippageBps: 0 });
    expect(cexFillPrice('buy', 100, 30_000, depth)).toEqual({ price: 100.1, slippageBps: 10 });
    expect(cexFillPrice('sell', 100, 30_000, depth).price).toBeCloseTo(99.9, 9);
    expect(() => cexFillPrice('buy', 0, 1, depth)).toThrow(MoneyError);
  });
});
