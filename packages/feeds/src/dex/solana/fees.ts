import { SOLANA_BASE_FEE_LAMPORTS, type SolanaFeeState } from '@arb/core';
import { percentileBigint } from '../../util/numbers.js';
import type { SolanaPrioritizationFee } from './rpc.js';

/** ARCHITECTURE §3.3: cuPrice = p75 of `getRecentPrioritizationFees` over the last ≤ 150 slots. */
export const SOLANA_FEE_PERCENTILE = 0.75;

export function cuPriceFromRecentFees(fees: readonly SolanaPrioritizationFee[]): bigint {
  const values = fees.map((f) => f.prioritizationFee).filter((v) => v >= 0n);
  return percentileBigint(values, SOLANA_FEE_PERCENTILE) ?? 0n;
}

export function solanaFeeStateFrom(
  fees: readonly SolanaPrioritizationFee[],
  ts: number,
  jitoTipLamports = 0n,
): SolanaFeeState {
  return {
    chain: 'solana',
    ts,
    cuPriceMicroLamports: cuPriceFromRecentFees(fees),
    baseFeeLamports: SOLANA_BASE_FEE_LAMPORTS,
    jitoTipLamports,
  };
}
