import { getAddressDecoder } from '@solana/kit';
import { FeedParseError } from '../../errors.js';

/**
 * Fixed-offset decoders for the three account types read on every tick. Offsets are derived from
 * the official program sources and verified against them on 2026-10-31:
 *
 * SPL Token account (spl-token `Account`): mint[32] owner[32] amount u64 → amount at byte 64.
 *
 * Orca Whirlpool (`orca-so/whirlpools`, programs/whirlpool/src/state/whirlpool.rs, `#[account]`):
 *   0  Anchor discriminator [8]
 *   8  whirlpools_config Pubkey [32]
 *   40 whirlpool_bump [u8; 1]
 *   41 tick_spacing u16
 *   43 fee_tier_index_seed [u8; 2]
 *   45 fee_rate u16             (hundredths of a basis point: 3000 = 0.30 %)
 *   47 protocol_fee_rate u16
 *   49 liquidity u128
 *   65 sqrt_price u128          (Q64.64: price_b_per_a = (sqrt_price / 2^64)^2)
 *   81 tick_current_index i32
 *   85 protocol_fee_owed_a u64
 *   93 protocol_fee_owed_b u64
 *   101 token_mint_a Pubkey
 *   133 token_vault_a Pubkey
 *   165 fee_growth_global_a u128
 *   181 token_mint_b Pubkey
 *   213 token_vault_b Pubkey
 *   ... LEN = 8 + 261 + 384 = 653
 *
 * Meteora DLMM `LbPair` (`MeteoraAg/dlmm-sdk`, idls/dlmm.json, program lb_clmm 0.12.0):
 *   0  discriminator [33, 11, 49, 98, 181, 101, 177, 13]
 *   8  parameters: StaticParameters [32] = base_factor u16 @8, filter_period u16, decay_period u16,
 *      reduction_factor u16, variable_fee_control u32, max_volatility_accumulator u32, min_bin_id i32,
 *      max_bin_id i32, protocol_share u16 @32, base_fee_power_factor u8 @34, function_type u8,
 *      collect_fee_mode u8, _padding [3]
 *   40 v_parameters: VariableParameters [32]
 *   72 bump_seed [u8; 1]
 *   73 bin_step_seed [u8; 2]
 *   75 pair_type u8
 *   76 active_id i32
 *   80 bin_step u16
 *   82 status u8
 *   83 require_base_factor_seed u8
 *   84 base_factor_seed [u8; 2]
 *   86 activation_type u8
 *   87 creator_pool_on_off_control u8
 *   88 token_x_mint Pubkey
 *   120 token_y_mint Pubkey
 *   152 reserve_x Pubkey
 *   184 reserve_y Pubkey
 *   price_y_per_x (raw units) = (1 + bin_step / 10 000)^active_id
 *   base fee = base_factor × bin_step × 10 × 10^base_fee_power_factor at 1e9 precision.
 *
 * Fixture tests encode synthetic accounts with these same offsets (live hosts are blocked here).
 */
export const SPL_TOKEN_ACCOUNT_LEN = 165;
export const SPL_TOKEN_AMOUNT_OFFSET = 64;

export const WHIRLPOOL_LEN = 653;
export const WHIRLPOOL_DISCRIMINATOR: readonly number[] = [63, 149, 209, 12, 225, 128, 99, 9];
export const WHIRLPOOL_TICK_SPACING_OFFSET = 41;
export const WHIRLPOOL_FEE_RATE_OFFSET = 45;
export const WHIRLPOOL_LIQUIDITY_OFFSET = 49;
export const WHIRLPOOL_SQRT_PRICE_OFFSET = 65;
export const WHIRLPOOL_TICK_CURRENT_INDEX_OFFSET = 81;
export const WHIRLPOOL_TOKEN_MINT_A_OFFSET = 101;
export const WHIRLPOOL_TOKEN_MINT_B_OFFSET = 181;

export const LB_PAIR_MIN_LEN = 216;
export const LB_PAIR_DISCRIMINATOR: readonly number[] = [33, 11, 49, 98, 181, 101, 177, 13];
export const LB_PAIR_BASE_FACTOR_OFFSET = 8;
export const LB_PAIR_BASE_FEE_POWER_FACTOR_OFFSET = 34;
export const LB_PAIR_ACTIVE_ID_OFFSET = 76;
export const LB_PAIR_BIN_STEP_OFFSET = 80;
export const LB_PAIR_TOKEN_X_MINT_OFFSET = 88;
export const LB_PAIR_TOKEN_Y_MINT_OFFSET = 120;

const TWO_POW_64 = 2 ** 64;

function view(data: Uint8Array): DataView {
  return new DataView(data.buffer, data.byteOffset, data.byteLength);
}

function assertLength(data: Uint8Array, min: number, what: string): void {
  if (data.byteLength < min) {
    throw new FeedParseError(
      `${what}: expected at least ${String(min)} bytes, got ${String(data.byteLength)}`,
    );
  }
}

export function readU16LE(data: Uint8Array, offset: number): number {
  assertLength(data, offset + 2, 'u16');
  return view(data).getUint16(offset, true);
}

export function readI32LE(data: Uint8Array, offset: number): number {
  assertLength(data, offset + 4, 'i32');
  return view(data).getInt32(offset, true);
}

export function readU64LE(data: Uint8Array, offset: number): bigint {
  assertLength(data, offset + 8, 'u64');
  return view(data).getBigUint64(offset, true);
}

export function readU128LE(data: Uint8Array, offset: number): bigint {
  assertLength(data, offset + 16, 'u128');
  const v = view(data);
  const lo = v.getBigUint64(offset, true);
  const hi = v.getBigUint64(offset + 8, true);
  return (hi << 64n) | lo;
}

export function readPubkey(data: Uint8Array, offset: number): string {
  assertLength(data, offset + 32, 'pubkey');
  return getAddressDecoder().decode(data.subarray(offset, offset + 32));
}

function hasDiscriminator(data: Uint8Array, discriminator: readonly number[]): boolean {
  return discriminator.every((byte, i) => data[i] === byte);
}

export function decodeBase64Account(base64: string): Uint8Array {
  return new Uint8Array(Buffer.from(base64, 'base64'));
}

/** SPL token account balance in smallest units. */
export function decodeSplTokenAmount(data: Uint8Array): bigint {
  assertLength(data, SPL_TOKEN_AMOUNT_OFFSET + 8, 'SPL token account');
  return readU64LE(data, SPL_TOKEN_AMOUNT_OFFSET);
}

export interface WhirlpoolState {
  tickSpacing: number;
  /** Hundredths of a basis point (3000 = 30 bps). */
  feeRate: number;
  liquidity: bigint;
  sqrtPrice: bigint;
  tickCurrentIndex: number;
  tokenMintA: string;
  tokenMintB: string;
}

export function decodeWhirlpool(data: Uint8Array): WhirlpoolState {
  assertLength(data, WHIRLPOOL_TOKEN_MINT_B_OFFSET + 32, 'Whirlpool account');
  if (!hasDiscriminator(data, WHIRLPOOL_DISCRIMINATOR)) {
    throw new FeedParseError('Whirlpool account: discriminator mismatch');
  }
  return {
    tickSpacing: readU16LE(data, WHIRLPOOL_TICK_SPACING_OFFSET),
    feeRate: readU16LE(data, WHIRLPOOL_FEE_RATE_OFFSET),
    liquidity: readU128LE(data, WHIRLPOOL_LIQUIDITY_OFFSET),
    sqrtPrice: readU128LE(data, WHIRLPOOL_SQRT_PRICE_OFFSET),
    tickCurrentIndex: readI32LE(data, WHIRLPOOL_TICK_CURRENT_INDEX_OFFSET),
    tokenMintA: readPubkey(data, WHIRLPOOL_TOKEN_MINT_A_OFFSET),
    tokenMintB: readPubkey(data, WHIRLPOOL_TOKEN_MINT_B_OFFSET),
  };
}

/** Token-B-per-token-A price from a Q64.64 sqrt price: (sqrtPrice / 2^64)^2 × 10^(decA − decB). */
export function whirlpoolPrice(sqrtPrice: bigint, decimalsA: number, decimalsB: number): number {
  if (sqrtPrice <= 0n) throw new FeedParseError('sqrtPrice must be > 0');
  const sqrt = Number(sqrtPrice) / TWO_POW_64;
  const price = sqrt * sqrt * 10 ** (decimalsA - decimalsB);
  if (!Number.isFinite(price) || price <= 0)
    throw new FeedParseError('whirlpool price out of range');
  return price;
}

/** Whirlpool `fee_rate` (hundredths of a bp) → bps. */
export function whirlpoolFeeBps(feeRate: number): number {
  return feeRate / 100;
}

export interface LbPairState {
  activeId: number;
  binStep: number;
  baseFactor: number;
  baseFeePowerFactor: number;
  tokenXMint: string;
  tokenYMint: string;
}

export function decodeLbPair(data: Uint8Array): LbPairState {
  assertLength(data, LB_PAIR_MIN_LEN, 'LbPair account');
  if (!hasDiscriminator(data, LB_PAIR_DISCRIMINATOR)) {
    throw new FeedParseError('LbPair account: discriminator mismatch');
  }
  return {
    activeId: readI32LE(data, LB_PAIR_ACTIVE_ID_OFFSET),
    binStep: readU16LE(data, LB_PAIR_BIN_STEP_OFFSET),
    baseFactor: readU16LE(data, LB_PAIR_BASE_FACTOR_OFFSET),
    baseFeePowerFactor: data[LB_PAIR_BASE_FEE_POWER_FACTOR_OFFSET] ?? 0,
    tokenXMint: readPubkey(data, LB_PAIR_TOKEN_X_MINT_OFFSET),
    tokenYMint: readPubkey(data, LB_PAIR_TOKEN_Y_MINT_OFFSET),
  };
}

/** Token-Y-per-token-X price of the active bin: (1 + binStep/10 000)^activeId × 10^(decX − decY). */
export function lbPairPrice(
  activeId: number,
  binStep: number,
  decimalsX: number,
  decimalsY: number,
): number {
  if (!Number.isInteger(binStep) || binStep <= 0) throw new FeedParseError('binStep must be > 0');
  const price = (1 + binStep / 10_000) ** activeId * 10 ** (decimalsX - decimalsY);
  if (!Number.isFinite(price) || price <= 0) throw new FeedParseError('lb pair price out of range');
  return price;
}

/** DLMM base fee in bps: base_factor × bin_step × 10 × 10^power / 1e9 × 1e4. */
export function lbPairBaseFeeBps(baseFactor: number, binStep: number, powerFactor: number): number {
  return (baseFactor * binStep * 10 ** powerFactor) / 10_000;
}

/** Decimals-adjusted quote-per-base price from two vault balances (Raydium AMM v4). */
export function vaultPrice(
  baseAmount: bigint,
  quoteAmount: bigint,
  baseDecimals: number,
  quoteDecimals: number,
): number {
  if (baseAmount <= 0n || quoteAmount <= 0n) throw new FeedParseError('vaults must be > 0');
  const price =
    Number(quoteAmount) / 10 ** quoteDecimals / (Number(baseAmount) / 10 ** baseDecimals);
  if (!Number.isFinite(price) || price <= 0) throw new FeedParseError('vault price out of range');
  return price;
}
