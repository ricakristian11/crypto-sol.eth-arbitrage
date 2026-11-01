import { address, getAddressEncoder } from '@solana/kit';
import {
  LB_PAIR_ACTIVE_ID_OFFSET,
  LB_PAIR_BASE_FACTOR_OFFSET,
  LB_PAIR_BASE_FEE_POWER_FACTOR_OFFSET,
  LB_PAIR_BIN_STEP_OFFSET,
  LB_PAIR_DISCRIMINATOR,
  LB_PAIR_MIN_LEN,
  LB_PAIR_TOKEN_X_MINT_OFFSET,
  LB_PAIR_TOKEN_Y_MINT_OFFSET,
  SPL_TOKEN_ACCOUNT_LEN,
  SPL_TOKEN_AMOUNT_OFFSET,
  WHIRLPOOL_DISCRIMINATOR,
  WHIRLPOOL_FEE_RATE_OFFSET,
  WHIRLPOOL_LEN,
  WHIRLPOOL_LIQUIDITY_OFFSET,
  WHIRLPOOL_SQRT_PRICE_OFFSET,
  WHIRLPOOL_TICK_CURRENT_INDEX_OFFSET,
  WHIRLPOOL_TICK_SPACING_OFFSET,
  WHIRLPOOL_TOKEN_MINT_A_OFFSET,
  WHIRLPOOL_TOKEN_MINT_B_OFFSET,
} from './layouts.js';

/**
 * Synthetic account encoders for tests. The live hosts (RPC, exchange and DEX APIs) are blocked in
 * the build sandbox, so fixtures cannot be recorded here; instead these encoders write the fields at
 * the offsets documented in layouts.ts (verified against the program sources) and the tests decode
 * them back. A recorded-account fixture test can be added by anyone with RPC access by dumping
 * `getMultipleAccounts(..., { encoding: 'base64' })` output into `__fixtures__/`.
 */
function pubkeyBytes(value: string): Uint8Array {
  return new Uint8Array(getAddressEncoder().encode(address(value)));
}

function writeU64(view: DataView, offset: number, value: bigint): void {
  view.setBigUint64(offset, value, true);
}

function writeU128(view: DataView, offset: number, value: bigint): void {
  const mask = (1n << 64n) - 1n;
  view.setBigUint64(offset, value & mask, true);
  view.setBigUint64(offset + 8, (value >> 64n) & mask, true);
}

export function encodeSplTokenAccount(amount: bigint, mint?: string, owner?: string): Uint8Array {
  const data = new Uint8Array(SPL_TOKEN_ACCOUNT_LEN);
  if (mint !== undefined) data.set(pubkeyBytes(mint), 0);
  if (owner !== undefined) data.set(pubkeyBytes(owner), 32);
  writeU64(new DataView(data.buffer), SPL_TOKEN_AMOUNT_OFFSET, amount);
  return data;
}

export interface WhirlpoolFields {
  sqrtPrice: bigint;
  feeRate: number;
  tickSpacing: number;
  liquidity?: bigint;
  tickCurrentIndex?: number;
  tokenMintA: string;
  tokenMintB: string;
}

export function encodeWhirlpool(fields: WhirlpoolFields): Uint8Array {
  const data = new Uint8Array(WHIRLPOOL_LEN);
  data.set(WHIRLPOOL_DISCRIMINATOR, 0);
  const view = new DataView(data.buffer);
  view.setUint16(WHIRLPOOL_TICK_SPACING_OFFSET, fields.tickSpacing, true);
  view.setUint16(WHIRLPOOL_FEE_RATE_OFFSET, fields.feeRate, true);
  writeU128(view, WHIRLPOOL_LIQUIDITY_OFFSET, fields.liquidity ?? 0n);
  writeU128(view, WHIRLPOOL_SQRT_PRICE_OFFSET, fields.sqrtPrice);
  view.setInt32(WHIRLPOOL_TICK_CURRENT_INDEX_OFFSET, fields.tickCurrentIndex ?? 0, true);
  data.set(pubkeyBytes(fields.tokenMintA), WHIRLPOOL_TOKEN_MINT_A_OFFSET);
  data.set(pubkeyBytes(fields.tokenMintB), WHIRLPOOL_TOKEN_MINT_B_OFFSET);
  return data;
}

/** Q64.64 sqrt price for a raw (smallest-unit) token-B-per-token-A price. */
export function sqrtPriceX64(priceBPerA: number, decimalsA: number, decimalsB: number): bigint {
  const raw = priceBPerA * 10 ** (decimalsB - decimalsA);
  return BigInt(Math.round(Math.sqrt(raw) * 2 ** 32)) << 32n;
}

export interface LbPairFields {
  activeId: number;
  binStep: number;
  baseFactor: number;
  baseFeePowerFactor?: number;
  tokenXMint: string;
  tokenYMint: string;
}

export function encodeLbPair(fields: LbPairFields): Uint8Array {
  const data = new Uint8Array(LB_PAIR_MIN_LEN + 32);
  data.set(LB_PAIR_DISCRIMINATOR, 0);
  const view = new DataView(data.buffer);
  view.setUint16(LB_PAIR_BASE_FACTOR_OFFSET, fields.baseFactor, true);
  data[LB_PAIR_BASE_FEE_POWER_FACTOR_OFFSET] = fields.baseFeePowerFactor ?? 0;
  view.setInt32(LB_PAIR_ACTIVE_ID_OFFSET, fields.activeId, true);
  view.setUint16(LB_PAIR_BIN_STEP_OFFSET, fields.binStep, true);
  data.set(pubkeyBytes(fields.tokenXMint), LB_PAIR_TOKEN_X_MINT_OFFSET);
  data.set(pubkeyBytes(fields.tokenYMint), LB_PAIR_TOKEN_Y_MINT_OFFSET);
  return data;
}

/** Active bin id whose price is closest to `priceYPerX` (human units) for the given bin step. */
export function activeIdForPrice(
  priceYPerX: number,
  binStep: number,
  decimalsX: number,
  decimalsY: number,
): number {
  const raw = priceYPerX * 10 ** (decimalsY - decimalsX);
  return Math.round(Math.log(raw) / Math.log(1 + binStep / 10_000));
}

export function toBase64(data: Uint8Array): string {
  return Buffer.from(data).toString('base64');
}
