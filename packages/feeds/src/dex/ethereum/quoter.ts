import { USDC_ETHEREUM, WETH, parseUnits, usdToUnits, type DexAmounts } from '@arb/core';
import { QUOTER_V2_ADDRESS, quoterV2Abi } from './abis.js';
import { USDC_ADDRESS, WETH_ADDRESS } from './addresses.js';
import type { EthereumClient } from './client.js';

export const UNISWAP_V3_FEE_TIERS = [500, 3000] as const;
export type UniswapV3FeeTier = (typeof UNISWAP_V3_FEE_TIERS)[number];

export interface UniswapV3Quote extends DexAmounts {
  /** Larger of the two legs' `gasEstimate` from QuoterV2 (gas units for the fee model). */
  gasEstimate: number;
}

interface SingleQuote {
  amountOut: bigint;
  gasEstimate: bigint;
}

/** `quoteExactInputSingle` is non-view (revert-based) and must go through `eth_call` (simulateContract). */
async function quoteExactInputSingle(
  client: EthereumClient,
  tokenIn: `0x${string}`,
  tokenOut: `0x${string}`,
  amountIn: bigint,
  fee: UniswapV3FeeTier,
): Promise<SingleQuote> {
  const { result } = await client.simulateContract({
    address: QUOTER_V2_ADDRESS,
    abi: quoterV2Abi,
    functionName: 'quoteExactInputSingle',
    args: [{ tokenIn, tokenOut, amountIn, fee, sqrtPriceLimitX96: 0n }],
  });
  const [amountOut, , , gasEstimate] = result;
  return { amountOut, gasEstimate };
}

/** Both directions for the notional: USDC→WETH with `notional` USDC, WETH→USDC with `notional / mid` wei. */
export async function quoteUniswapV3(
  client: EthereumClient,
  fee: UniswapV3FeeTier,
  notionalUsd: number,
  referenceMid: number,
): Promise<UniswapV3Quote> {
  const amountInBuy = parseUnits(notionalUsd, USDC_ETHEREUM.decimals);
  const amountInSell = usdToUnits(notionalUsd, WETH.decimals, referenceMid);
  const [buy, sell] = await Promise.all([
    quoteExactInputSingle(client, USDC_ADDRESS, WETH_ADDRESS, amountInBuy, fee),
    quoteExactInputSingle(client, WETH_ADDRESS, USDC_ADDRESS, amountInSell, fee),
  ]);
  const gas = buy.gasEstimate > sell.gasEstimate ? buy.gasEstimate : sell.gasEstimate;
  return {
    amountInBuy,
    amountOutBuy: buy.amountOut,
    amountInSell,
    amountOutSell: sell.amountOut,
    gasEstimate: Number(gas),
  };
}
