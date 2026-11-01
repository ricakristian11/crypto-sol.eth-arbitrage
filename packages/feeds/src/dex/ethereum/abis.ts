import { parseAbi } from 'viem';

/** ARCHITECTURE §3.2: mainnet contract addresses, read-only calls only. */
export const QUOTER_V2_ADDRESS = '0x61fFE014bA17989E743c5F6cB21bF9697530B21e' as const;
export const UNISWAP_V3_FACTORY_ADDRESS = '0x1F98431c8aD98523631AE4a59f267346ea31F984' as const;
export const SUSHI_ROUTER02_ADDRESS = '0xd9e1cE17f2641f24aE83637ab66a2cca9C378B9F' as const;
export const CURVE_TRICRYPTO_USDC_ADDRESS = '0x7F86Bf177Dd4F3494b841a37e810A34dD56c829B' as const;
export const MULTICALL3_ADDRESS = '0xcA11bde05977b3631167028862bE2a173976CA11' as const;
export const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000' as const;

/** TricryptoUSDC coin order: 0 USDC, 1 WBTC, 2 WETH (asserted at boot via `coins(i)`). */
export const CURVE_USDC_INDEX = 0n;
export const CURVE_WETH_INDEX = 2n;

export const quoterV2Abi = parseAbi([
  'struct QuoteExactInputSingleParams { address tokenIn; address tokenOut; uint256 amountIn; uint24 fee; uint160 sqrtPriceLimitX96; }',
  'function quoteExactInputSingle(QuoteExactInputSingleParams params) returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)',
]);

export const uniswapV3FactoryAbi = parseAbi([
  'function getPool(address tokenA, address tokenB, uint24 fee) view returns (address pool)',
  'function feeAmountTickSpacing(uint24 fee) view returns (int24)',
]);

export const uniswapV2RouterAbi = parseAbi([
  'function getAmountsOut(uint256 amountIn, address[] path) view returns (uint256[] amounts)',
]);

export const curveTricryptoAbi = parseAbi([
  'function get_dy(uint256 i, uint256 j, uint256 dx) view returns (uint256)',
  'function coins(uint256 arg0) view returns (address)',
]);
