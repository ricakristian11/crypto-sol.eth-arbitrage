import { MoneyError } from './errors.js';
import { assertFinite, bigintToUsd, parseUnits, pow10 } from './money.js';
import { MICRO_LAMPORTS_PER_LAMPORT, SOLANA_BASE_FEE_LAMPORTS, TOKENS } from './tokens.js';
import type { Chain, NetworkFeeState, Side } from './types.js';
import type { Venue } from './venues.js';

export interface SolanaFeeInput {
  signatures: number;
  cuLimit: number;
  cuPriceMicroLamports: bigint;
  jitoTipLamports?: bigint;
  baseFeeLamports?: bigint;
}

function assertCount(value: number, what: string): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new MoneyError(`${what} must be a non-negative integer, got ${String(value)}`);
  }
}

/** signatures × 5 000 + ceil(cuLimit × cuPrice / 1e6) + jito tip, in lamports (ARCHITECTURE §3.3). */
export function solanaNetworkFeeLamports(input: SolanaFeeInput): bigint {
  assertCount(input.signatures, 'signatures');
  assertCount(input.cuLimit, 'cuLimit');
  if (input.cuPriceMicroLamports < 0n) throw new MoneyError('cuPriceMicroLamports must be ≥ 0');
  const baseFee = input.baseFeeLamports ?? SOLANA_BASE_FEE_LAMPORTS;
  const tip = input.jitoTipLamports ?? 0n;
  if (tip < 0n) throw new MoneyError('jitoTipLamports must be ≥ 0');
  const priorityMicro = BigInt(input.cuLimit) * input.cuPriceMicroLamports;
  const priority = (priorityMicro + MICRO_LAMPORTS_PER_LAMPORT - 1n) / MICRO_LAMPORTS_PER_LAMPORT;
  return BigInt(input.signatures) * baseFee + priority + tip;
}

export interface EthereumFeeInput {
  gasUnits: number;
  baseFeePerGas: bigint;
  priorityFeePerGas: bigint;
}

/** gasUnits × (baseFeePerGas + priorityFeePerGas) in wei. */
export function ethereumNetworkFeeWei(input: EthereumFeeInput): bigint {
  assertCount(input.gasUnits, 'gasUnits');
  if (input.baseFeePerGas < 0n || input.priorityFeePerGas < 0n) {
    throw new MoneyError('gas prices must be ≥ 0');
  }
  return BigInt(input.gasUnits) * (input.baseFeePerGas + input.priorityFeePerGas);
}

export function lamportsToUsd(lamports: bigint, solPriceUsd: number): number {
  return bigintToUsd(lamports, TOKENS.solana.base.decimals, solPriceUsd);
}

export function weiToUsd(wei: bigint, ethPriceUsd: number): number {
  return bigintToUsd(wei, TOKENS.ethereum.base.decimals, ethPriceUsd);
}

export function solToLamports(sol: number): bigint {
  return parseUnits(sol, TOKENS.solana.base.decimals);
}

export function gweiToWei(gwei: number): bigint {
  return parseUnits(gwei, 9);
}

/** Network fee in USD for one swap on `venue` given the current fee state (0 for CEX venues). */
export function networkFeeUsdFor(venue: Venue, fee: NetworkFeeState, basePriceUsd: number): number {
  if (venue.kind === 'cex') return 0;
  if (venue.chain !== fee.chain) throw new MoneyError('fee state chain does not match venue chain');
  switch (fee.chain) {
    case 'solana':
      return lamportsToUsd(
        solanaNetworkFeeLamports({
          signatures: 1,
          cuLimit: venue.txUnits,
          cuPriceMicroLamports: fee.cuPriceMicroLamports,
          baseFeeLamports: fee.baseFeeLamports,
          jitoTipLamports: fee.jitoTipLamports,
        }),
        basePriceUsd,
      );
    case 'ethereum':
      return weiToUsd(
        ethereumNetworkFeeWei({
          gasUnits: venue.txUnits,
          baseFeePerGas: fee.baseFeePerGasWei,
          priorityFeePerGas: fee.priorityFeePerGasWei,
        }),
        basePriceUsd,
      );
  }
}

const FEE_SCALE = 100_000_000n; // bps with 4 fractional digits → 1e4 bps × 1e4

/**
 * Constant-product swap output: out = y·Δx(1−f) / (x + Δx(1−f)), all in smallest units.
 * `feeBps` may be fractional (resolution 0.0001 bps).
 */
export function constantProductOut(
  reserveIn: bigint,
  reserveOut: bigint,
  amountIn: bigint,
  feeBps: number,
): bigint {
  assertFinite(feeBps, 'feeBps');
  if (feeBps < 0 || feeBps >= 10_000) throw new MoneyError('feeBps must be in [0, 10000)');
  if (reserveIn <= 0n || reserveOut <= 0n) throw new MoneyError('reserves must be > 0');
  if (amountIn < 0n) throw new MoneyError('amountIn must be ≥ 0');
  const feeScaled = BigInt(Math.round(feeBps * 10_000));
  const amountInWithFee = amountIn * (FEE_SCALE - feeScaled);
  return (reserveOut * amountInWithFee) / (reserveIn * FEE_SCALE + amountInWithFee);
}

/** |effective / mid − 1| in bps. */
export function priceImpactBps(mid: number, effectivePrice: number): number {
  assertFinite(mid, 'mid');
  assertFinite(effectivePrice, 'effectivePrice');
  if (mid <= 0) throw new MoneyError('mid must be > 0');
  return Math.abs(effectivePrice / mid - 1) * 10_000;
}

export interface VirtualReserves {
  base: bigint;
  quote: bigint;
}

/** Splits TVL 50/50 into virtual constant-product reserves at `midPrice` (quote per base). */
export function virtualReservesFromTvl(
  tvlUsd: number,
  midPrice: number,
  baseDecimals: number,
  quoteDecimals: number,
): VirtualReserves {
  assertFinite(tvlUsd, 'tvlUsd');
  assertFinite(midPrice, 'midPrice');
  if (tvlUsd <= 0 || midPrice <= 0) throw new MoneyError('tvlUsd and midPrice must be > 0');
  const half = tvlUsd / 2;
  const quote = parseUnits(half, quoteDecimals);
  const base = parseUnits(half / midPrice, baseDecimals);
  if (quote <= 0n || base <= 0n) throw new MoneyError('TVL too small for the given decimals');
  return { base, quote };
}

export interface CexDepth {
  /** Notional (USD) available at the top of book before slippage starts. */
  topOfBookUsd: number;
  /** Extra slippage in bps per additional $10k beyond the top of book. */
  slippageBpsPer10k: number;
}

export interface CexFill {
  price: number;
  slippageBps: number;
}

/** Fill price on a CEX level: 0 slippage up to `topOfBookUsd`, then linear bps per extra $10k. */
export function cexFillPrice(
  side: Side,
  levelPrice: number,
  notionalUsd: number,
  depth: CexDepth,
): CexFill {
  assertFinite(levelPrice, 'levelPrice');
  assertFinite(notionalUsd, 'notionalUsd');
  if (levelPrice <= 0) throw new MoneyError('levelPrice must be > 0');
  const excess = Math.max(0, notionalUsd - depth.topOfBookUsd);
  const slippageBps = (excess / 10_000) * depth.slippageBpsPer10k;
  const factor = side === 'buy' ? 1 + slippageBps / 10_000 : 1 - slippageBps / 10_000;
  return { price: levelPrice * factor, slippageBps };
}

export function unitsOf(chain: Chain, side: 'base' | 'quote'): bigint {
  return pow10(TOKENS[chain][side].decimals);
}
