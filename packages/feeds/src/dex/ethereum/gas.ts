import { WEI_PER_GWEI, type EthereumFeeState } from '@arb/core';
import { FeedParseError } from '../../errors.js';
import { medianBigint } from '../../util/numbers.js';
import type { EthereumClient } from './client.js';

export const ETH_FEE_HISTORY_BLOCKS = 10;
export const ETH_FEE_HISTORY_PERCENTILES = [50];
/** Tip floor: 0.01 gwei. */
export const MIN_PRIORITY_FEE_WEI = WEI_PER_GWEI / 100n;

export interface FeeHistoryLike {
  baseFeePerGas: readonly bigint[];
  reward?: readonly (readonly bigint[])[] | undefined;
}

/**
 * ARCHITECTURE §3.3: nextBaseFee = last element of `baseFeePerGas` (the block after the newest),
 * tip = median of the 50th-percentile rewards over the last 10 blocks, floored at 0.01 gwei.
 */
export function feeStateFromHistory(history: FeeHistoryLike, ts: number): EthereumFeeState {
  const nextBaseFee = history.baseFeePerGas[history.baseFeePerGas.length - 1];
  if (nextBaseFee === undefined) throw new FeedParseError('eth_feeHistory returned no base fees');
  const p50 = (history.reward ?? []).map((block) => block[0] ?? 0n).filter((v) => v > 0n);
  const median = medianBigint(p50) ?? 0n;
  const tip = median > MIN_PRIORITY_FEE_WEI ? median : MIN_PRIORITY_FEE_WEI;
  return { chain: 'ethereum', ts, baseFeePerGasWei: nextBaseFee, priorityFeePerGasWei: tip };
}

export async function fetchEthereumFeeState(
  client: EthereumClient,
  ts: number,
): Promise<EthereumFeeState> {
  const history = await client.getFeeHistory({
    blockCount: ETH_FEE_HISTORY_BLOCKS,
    rewardPercentiles: [...ETH_FEE_HISTORY_PERCENTILES],
  });
  return feeStateFromHistory(history, ts);
}
