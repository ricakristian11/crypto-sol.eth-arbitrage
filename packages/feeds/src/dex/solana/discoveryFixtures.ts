import { SOL, USDC_SOLANA } from '@arb/core';
import { jsonResponse } from '../../testing/fakeFetch.js';

/**
 * Discovery fixtures in the documented response shape of each API (ARCHITECTURE §3.2) with synthetic
 * values: the DEX REST hosts are blocked in this sandbox, so nothing could be recorded here.
 */
export const RAYDIUM_POOL_ID = '58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2';
export const RAYDIUM_VAULT_A = 'DQyrAcCrDXQ7NeoqGgDCZwBvWDcYmFCjSb9JtteuvPpz';
export const RAYDIUM_VAULT_B = 'HLmqeL62xR1QoZ1HKKbXRrdN1p3phKpxRMb2VVopvBBz';
export const ORCA_POOL = 'Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE';
export const ORCA_SMALL_POOL = 'HJPjoWUrhoZzkNfRpHuieeFk9WcZWjwy6PBjZ81ngndJ';
export const METEORA_POOL = '5rCf1DM8LjKTw4YqhnoLcngyZYeNnQqztScTogYHAS6';
const RAYDIUM_PROGRAM = '675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8';
const OTHER_MINT = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';

const mintInfo = (address: string, decimals: number): object => ({
  address,
  decimals,
  symbol: 'x',
});

/** Response bodies in the documented shape of each API (ARCHITECTURE §3.2); recorded shape, synthetic values. */
export function discoveryRoutes(): Record<string, () => Response> {
  return {
    'api-v3.raydium.io/pools/info/mint': () =>
      jsonResponse({
        id: 'req-1',
        success: true,
        data: {
          count: 1,
          data: [
            {
              type: 'Standard',
              programId: RAYDIUM_PROGRAM,
              id: RAYDIUM_POOL_ID,
              // mints come back USDC-first here to exercise the vault mapping
              mintA: mintInfo(USDC_SOLANA.address, 6),
              mintB: mintInfo(SOL.address, 9),
              price: 150.2,
              feeRate: 0.0025,
              tvl: 20_000_000,
            },
          ],
          hasNextPage: false,
        },
      }),
    'api-v3.raydium.io/pools/key/ids': () =>
      jsonResponse({
        id: 'req-2',
        success: true,
        data: [
          {
            programId: RAYDIUM_PROGRAM,
            id: RAYDIUM_POOL_ID,
            mintA: mintInfo(USDC_SOLANA.address, 6),
            mintB: mintInfo(SOL.address, 9),
            vault: { A: RAYDIUM_VAULT_A, B: RAYDIUM_VAULT_B },
            authority: '5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1',
          },
        ],
      }),
    'api.orca.so/v2/solana/pools': () =>
      jsonResponse({
        data: [
          {
            address: ORCA_SMALL_POOL,
            tokenMintA: SOL.address,
            tokenMintB: USDC_SOLANA.address,
            tickSpacing: 64,
            feeRate: 3000,
            tvlUsdc: '1500000.5',
          },
          {
            address: 'AUEN5XJ9MMtj73WUeodEE3NaDvRx3Ub9tTJ7HHNwL4ps',
            tokenMintA: OTHER_MINT,
            tokenMintB: USDC_SOLANA.address,
            tickSpacing: 64,
            feeRate: 3000,
            tvlUsdc: '99000000',
          },
          {
            address: ORCA_POOL,
            tokenMintA: SOL.address,
            tokenMintB: USDC_SOLANA.address,
            tickSpacing: 4,
            feeRate: 400,
            tvlUsdc: '40000000.25',
            price: '150.1',
          },
          { address: 'broken' },
        ],
        meta: { cursor: { previous: null, next: null } },
      }),
    'dlmm.datapi.meteora.ag/pools': () =>
      jsonResponse({
        data: [
          {
            address: METEORA_POOL,
            name: 'SOL-USDC',
            mint_x: SOL.address,
            mint_y: USDC_SOLANA.address,
            bin_step: 20,
            base_fee_percentage: '0.2',
            liquidity: '15000000.75',
          },
          {
            address: '2AXXcN6oN9bBT5owwmTH53C7QHUXvhLeu718Kqt8rvY2',
            name: 'BONK-USDC',
            mint_x: OTHER_MINT,
            mint_y: USDC_SOLANA.address,
            bin_step: 100,
            base_fee_percentage: '1',
            liquidity: '90000000',
          },
        ],
        total: 2,
      }),
  };
}
