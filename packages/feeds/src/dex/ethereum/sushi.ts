import { USDC_ETHEREUM, WETH, parseUnits, usdToUnits, type DexAmounts } from '@arb/core';
import { FeedParseError } from '../../errors.js';
import { SUSHI_ROUTER02_ADDRESS, uniswapV2RouterAbi } from './abis.js';
import { USDC_ADDRESS, WETH_ADDRESS } from './addresses.js';
import type { EthereumClient } from './client.js';

async function getAmountOut(
  client: EthereumClient,
  amountIn: bigint,
  path: readonly [`0x${string}`, `0x${string}`],
): Promise<bigint> {
  const amounts = await client.readContract({
    address: SUSHI_ROUTER02_ADDRESS,
    abi: uniswapV2RouterAbi,
    functionName: 'getAmountsOut',
    args: [amountIn, [...path]],
  });
  const out = amounts[amounts.length - 1];
  if (out === undefined) throw new FeedParseError('getAmountsOut returned no amounts');
  return out;
}

/** Sushiswap V2 Router02 `getAmountsOut` in both directions (thin liquidity: demo venue). */
export async function quoteSushi(
  client: EthereumClient,
  notionalUsd: number,
  referenceMid: number,
): Promise<DexAmounts> {
  const amountInBuy = parseUnits(notionalUsd, USDC_ETHEREUM.decimals);
  const amountInSell = usdToUnits(notionalUsd, WETH.decimals, referenceMid);
  const [amountOutBuy, amountOutSell] = await Promise.all([
    getAmountOut(client, amountInBuy, [USDC_ADDRESS, WETH_ADDRESS]),
    getAmountOut(client, amountInSell, [WETH_ADDRESS, USDC_ADDRESS]),
  ]);
  return { amountInBuy, amountOutBuy, amountInSell, amountOutSell };
}
