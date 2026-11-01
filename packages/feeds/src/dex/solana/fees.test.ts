import { describe, expect, it } from 'vitest';
import { cuPriceFromRecentFees, solanaFeeStateFrom } from './fees.js';

describe('solana priority fees', () => {
  it('takes the p75 of recent prioritization fees', () => {
    const fees = [0n, 100n, 2_000n, 50_000n, 10n, 999n, 1_500n, 250n].map(
      (prioritizationFee, i) => ({
        prioritizationFee,
        slot: BigInt(i),
      }),
    );
    expect(cuPriceFromRecentFees(fees)).toBe(1_500n);
    expect(cuPriceFromRecentFees([])).toBe(0n);
  });

  it('builds a SolanaFeeState with the 5 000 lamport base fee and optional tip', () => {
    const state = solanaFeeStateFrom([{ prioritizationFee: 20_000n, slot: 1n }], 123, 7n);
    expect(state).toEqual({
      chain: 'solana',
      ts: 123,
      cuPriceMicroLamports: 20_000n,
      baseFeeLamports: 5_000n,
      jitoTipLamports: 7n,
    });
  });
});
