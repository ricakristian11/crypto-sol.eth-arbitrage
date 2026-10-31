import { z } from 'zod';
import type { Chain } from '../types.js';

export const PaperChainConfigSchema = z.object({
  /** Time between gate pass and execution: Solana ≈ 1–2 slots, Ethereum = one block. */
  latencyMs: z.number().int().min(0).max(120_000),
  /** Independent probability that the execution fails (competition / dropped tx): network fee is still paid. */
  fillFailureProb: z.number().min(0).max(1),
});
export type PaperChainConfig = z.output<typeof PaperChainConfigSchema>;

/**
 * Tuned so the simulated Solana win rate lands in the 40–80 % band (see sim/venueProfiles.ts):
 * Solana 600 ms latency / 25 % fill failure, Ethereum 12 s latency / 35 % fill failure.
 */
export const DEFAULT_PAPER_CHAIN_CONFIG: Readonly<Record<Chain, PaperChainConfig>> = {
  solana: { latencyMs: 600, fillFailureProb: 0.25 },
  ethereum: { latencyMs: 12_000, fillFailureProb: 0.35 },
};

export const PaperConfigSchema = z.object({
  notionalUsd: z.number().positive().max(1_000_000).default(1_000),
  /** Opportunities below this net bps are never considered. */
  minNetBps: z.number().min(-1_000).max(1_000).default(5),
  autoTrade: z.boolean().default(true),
  /** Seed per venue: USD-equivalent quote balance, resolved into quote units at the first observed mid. */
  seedQuoteUsd: z.number().positive().max(100_000_000).default(5_000),
  /** Seed per venue: USD worth of base at the first observed mid. */
  seedBaseUsd: z.number().min(0).max(100_000_000).default(5_000),
  rebalanceCostBps: z.number().min(0).max(1_000).default(2),
  maxEquityCurvePoints: z.number().int().positive().max(100_000).default(500),
  maxLastTrades: z.number().int().positive().max(10_000).default(50),
  chains: z
    .object({
      solana: PaperChainConfigSchema.prefault(DEFAULT_PAPER_CHAIN_CONFIG.solana),
      ethereum: PaperChainConfigSchema.prefault(DEFAULT_PAPER_CHAIN_CONFIG.ethereum),
    })
    .prefault({}),
});

export type PaperConfig = z.output<typeof PaperConfigSchema>;
export type PaperConfigInput = z.input<typeof PaperConfigSchema>;

export function parsePaperConfig(input: unknown = {}): PaperConfig {
  return PaperConfigSchema.parse(input);
}

export const DEFAULT_PAPER_CONFIG: PaperConfig = parsePaperConfig({});
