import { USDC_ETHEREUM, WETH } from '@arb/core';
import { getAddress, type Address } from 'viem';

/** Core token addresses re-typed (and checksummed) for viem. */
export const WETH_ADDRESS: Address = getAddress(WETH.address);
export const USDC_ADDRESS: Address = getAddress(USDC_ETHEREUM.address);
