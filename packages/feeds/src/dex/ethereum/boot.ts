import type { EthereumVenueId } from '@arb/core';
import { isAddressEqual } from 'viem';
import { FeedBootError } from '../../errors.js';
import { UNISWAP_V3_FACTORY_ADDRESS, ZERO_ADDRESS, uniswapV3FactoryAbi } from './abis.js';
import { USDC_ADDRESS, WETH_ADDRESS } from './addresses.js';
import type { EthereumClient } from './client.js';
import { assertCurveCoins } from './curve.js';
import type { UniswapV3FeeTier } from './quoter.js';

export const ETHEREUM_DEX_VENUES = [
  'uniswap-v3-500',
  'uniswap-v3-3000',
  'sushiswap-v2',
  'curve-tricrypto',
] as const;
export type EthereumDexVenue = (typeof ETHEREUM_DEX_VENUES)[number];

export const UNISWAP_FEE_BY_VENUE: Readonly<Partial<Record<EthereumVenueId, UniswapV3FeeTier>>> = {
  'uniswap-v3-500': 500,
  'uniswap-v3-3000': 3000,
};

/** Pool exists and the fee tier is enabled (`feeAmountTickSpacing(fee) != 0`) rather than hard-coded. */
export async function assertUniswapV3Pool(
  client: EthereumClient,
  fee: UniswapV3FeeTier,
): Promise<void> {
  const [pool, tickSpacing] = await Promise.all([
    client.readContract({
      address: UNISWAP_V3_FACTORY_ADDRESS,
      abi: uniswapV3FactoryAbi,
      functionName: 'getPool',
      args: [WETH_ADDRESS, USDC_ADDRESS, fee],
    }),
    client.readContract({
      address: UNISWAP_V3_FACTORY_ADDRESS,
      abi: uniswapV3FactoryAbi,
      functionName: 'feeAmountTickSpacing',
      args: [fee],
    }),
  ]);
  if (isAddressEqual(pool, ZERO_ADDRESS)) {
    throw new FeedBootError(`uniswap-v3: no WETH/USDC pool for fee ${String(fee)}`);
  }
  if (tickSpacing === 0) {
    throw new FeedBootError(`uniswap-v3: fee tier ${String(fee)} is not enabled`);
  }
}

/** Runs every boot invariant for the configured venues; throws FeedBootError on the first failure. */
export async function runEthereumBootChecks(
  client: EthereumClient,
  venues: readonly EthereumDexVenue[],
): Promise<void> {
  const checks: Promise<void>[] = [];
  for (const venue of venues) {
    const fee = UNISWAP_FEE_BY_VENUE[venue];
    if (fee !== undefined) checks.push(assertUniswapV3Pool(client, fee));
    if (venue === 'curve-tricrypto') checks.push(assertCurveCoins(client));
  }
  await Promise.all(checks);
}
