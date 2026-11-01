import {
  ChainSchema,
  VenueQuoteWireSchema,
  bigintString,
  type MarketSnapshot,
  type NetworkFeeState,
} from '@arb/core';
import { z } from 'zod';
import { FeedParseError } from '../errors.js';
import { safeJsonParse } from '../util/json.js';

/** JSONL line format of `data/history/*.jsonl`: one MarketSnapshot per line, bigint as strings. */
const SolanaFeeLineSchema = z.strictObject({
  chain: z.literal('solana'),
  ts: z.number(),
  cuPriceMicroLamports: bigintString,
  baseFeeLamports: bigintString,
  jitoTipLamports: bigintString,
});

const EthereumFeeLineSchema = z.strictObject({
  chain: z.literal('ethereum'),
  ts: z.number(),
  baseFeePerGasWei: bigintString,
  priorityFeePerGasWei: bigintString,
});

export const MarketSnapshotLineSchema = z.strictObject({
  chain: ChainSchema,
  ts: z.number().finite(),
  quotes: z.array(VenueQuoteWireSchema),
  networkFee: z
    .discriminatedUnion('chain', [SolanaFeeLineSchema, EthereumFeeLineSchema])
    .optional(),
});
export type MarketSnapshotLine = z.infer<typeof MarketSnapshotLineSchema>;

export const MAX_JSONL_LINE_BYTES = 1_048_576;

function feeToLine(fee: NetworkFeeState): MarketSnapshotLine['networkFee'] {
  switch (fee.chain) {
    case 'solana':
      return {
        chain: 'solana',
        ts: fee.ts,
        cuPriceMicroLamports: fee.cuPriceMicroLamports.toString(),
        baseFeeLamports: fee.baseFeeLamports.toString(),
        jitoTipLamports: fee.jitoTipLamports.toString(),
      };
    case 'ethereum':
      return {
        chain: 'ethereum',
        ts: fee.ts,
        baseFeePerGasWei: fee.baseFeePerGasWei.toString(),
        priorityFeePerGasWei: fee.priorityFeePerGasWei.toString(),
      };
  }
}

function feeFromLine(fee: NonNullable<MarketSnapshotLine['networkFee']>): NetworkFeeState {
  switch (fee.chain) {
    case 'solana':
      return {
        chain: 'solana',
        ts: fee.ts,
        cuPriceMicroLamports: BigInt(fee.cuPriceMicroLamports),
        baseFeeLamports: BigInt(fee.baseFeeLamports),
        jitoTipLamports: BigInt(fee.jitoTipLamports),
      };
    case 'ethereum':
      return {
        chain: 'ethereum',
        ts: fee.ts,
        baseFeePerGasWei: BigInt(fee.baseFeePerGasWei),
        priorityFeePerGasWei: BigInt(fee.priorityFeePerGasWei),
      };
  }
}

export function snapshotToLine(snapshot: MarketSnapshot): string {
  const line: MarketSnapshotLine = {
    chain: snapshot.chain,
    ts: snapshot.ts,
    quotes: snapshot.quotes.map((q) => ({ ...q, fee: { ...q.fee } })),
  };
  if (snapshot.networkFee !== undefined) line.networkFee = feeToLine(snapshot.networkFee);
  return JSON.stringify(line);
}

export function snapshotFromLine(text: string): MarketSnapshot {
  if (text.length > MAX_JSONL_LINE_BYTES) throw new FeedParseError('JSONL line too long');
  const parsed = MarketSnapshotLineSchema.safeParse(safeJsonParse(text));
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new FeedParseError(
      `invalid snapshot line: ${issue === undefined ? '?' : `${issue.path.map(String).join('.')}: ${issue.message}`}`,
    );
  }
  const line = parsed.data;
  const snapshot: MarketSnapshot = {
    chain: line.chain,
    ts: line.ts,
    quotes: line.quotes.map((q) => ({ ...q, fee: { ...q.fee } })),
  };
  if (line.networkFee !== undefined) snapshot.networkFee = feeFromLine(line.networkFee);
  return snapshot;
}
