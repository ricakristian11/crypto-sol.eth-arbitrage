import { USDC_ETHEREUM, WETH, parseUnits, usdToUnits, type DexAmounts } from '@arb/core';
import { isAddressEqual } from 'viem';
import { FeedBootError } from '../../errors.js';
import {
  CURVE_TRICRYPTO_USDC_ADDRESS,
  CURVE_USDC_INDEX,
  CURVE_WETH_INDEX,
  curveTricryptoAbi,
} from './abis.js';
import { USDC_ADDRESS, WETH_ADDRESS } from './addresses.js';
import type { EthereumClient } from './client.js';

function getDy(client: EthereumClient, i: bigint, j: bigint, dx: bigint): Promise<bigint> {
  return client.readContract({
    address: CURVE_TRICRYPTO_USDC_ADDRESS,
    abi: curveTricryptoAbi,
    functionName: 'get_dy',
    args: [i, j, dx],
  });
}

/** Curve TricryptoUSDC: `get_dy(0, 2, usdc)` buys WETH, `get_dy(2, 0, wei)` sells it. */
export async function quoteCurve(
  client: EthereumClient,
  notionalUsd: number,
  referenceMid: number,
): Promise<DexAmounts> {
  const amountInBuy = parseUnits(notionalUsd, USDC_ETHEREUM.decimals);
  const amountInSell = usdToUnits(notionalUsd, WETH.decimals, referenceMid);
  const [amountOutBuy, amountOutSell] = await Promise.all([
    getDy(client, CURVE_USDC_INDEX, CURVE_WETH_INDEX, amountInBuy),
    getDy(client, CURVE_WETH_INDEX, CURVE_USDC_INDEX, amountInSell),
  ]);
  return { amountInBuy, amountOutBuy, amountInSell, amountOutSell };
}

/** Boot check: the coin order assumed by `get_dy` must match the pool (ARCHITECTURE §3.2). */
export async function assertCurveCoins(client: EthereumClient): Promise<void> {
  const [coin0, coin2] = await Promise.all([
    client.readContract({
      address: CURVE_TRICRYPTO_USDC_ADDRESS,
      abi: curveTricryptoAbi,
      functionName: 'coins',
      args: [CURVE_USDC_INDEX],
    }),
    client.readContract({
      address: CURVE_TRICRYPTO_USDC_ADDRESS,
      abi: curveTricryptoAbi,
      functionName: 'coins',
      args: [CURVE_WETH_INDEX],
    }),
  ]);
  if (!isAddressEqual(coin0, USDC_ADDRESS)) {
    throw new FeedBootError(`curve-tricrypto: coins(0) is ${coin0}, expected USDC`);
  }
  if (!isAddressEqual(coin2, WETH_ADDRESS)) {
    throw new FeedBootError(`curve-tricrypto: coins(2) is ${coin2}, expected WETH`);
  }
}
