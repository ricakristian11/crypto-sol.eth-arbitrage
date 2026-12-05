import { z } from 'zod';
import type { Chain } from '../types.js';

export const PaperChainConfigSchema = z.object({
  /** Time between gate pass and execution: Solana ≈ 1–2 slots, Ethereum = one block. */
  latencyMs: z.number().int().min(0).max(120_000),
  /**
   * Fill-failure probability of an uncontested opportunity (expected net ≈ 0 bps): competition from other
   * searchers, dropped transactions. The network fee is still paid.
   */
  fillFailureProb: z.number().min(0).max(1),
  /**
   * Extra failure probability per bps of expected net: contested (large-spread) opportunities are the ones
   * integrated searchers win, so the fill probability decreases with spread size (ARCHITECTURE §3.5).
   */
  fillFailureSlopePerBps: z.number().min(0).max(1).default(0),
  /** Cap on the total fill-failure probability. */
  maxFillFailureProb: z.number().min(0).max(1).default(1),
});
export type PaperChainConfig = z.output<typeof PaperChainConfigSchema>;
export type PaperChainConfigInput = z.input<typeof PaperChainConfigSchema>;

/**
 * Anchored to published measurements and tuned so the simulated Solana win rate lands in the 50–65 % band
 * of ARCHITECTURE §3.5 over six seeds (see sim/venueProfiles.ts and sim/session.test.ts):
 * - Solana 600 ms latency; failure 0.25 + 0.01/bps of expected net, capped at 0.55. Paper trades mostly
 *   carry 5–20 bps of expected net, so the realised failure rate is ≈ 0.38–0.47 per 2 h session, i.e. the
 *   searcher lands 53–62 % of its sends: the optimistic end of the "40–60 % of bot transactions land"
 *   range measured on Solana (ISSTA 2025 reported a 58 % failure rate for bots). Filled Solana trades win
 *   95–99 % of the time (600 ms rarely erases a 2–15 s dislocation), so the win rate is essentially
 *   (1 − failure rate) × 0.97 and this parameter is what places it in the band.
 * - Ethereum 12 s latency (one block); failure 0.40 + 0.015/bps, capped at 0.80: non-integrated searchers
 *   land only 0.20–0.50 of contested Ethereum opportunities (2026 Binance/Uniswap simulation study).
 */
export const DEFAULT_PAPER_CHAIN_CONFIG: Readonly<Record<Chain, PaperChainConfig>> = {
  solana: {
    latencyMs: 600,
    fillFailureProb: 0.25,
    fillFailureSlopePerBps: 0.01,
    maxFillFailureProb: 0.55,
  },
  ethereum: {
    latencyMs: 12_000,
    fillFailureProb: 0.4,
    fillFailureSlopePerBps: 0.015,
    maxFillFailureProb: 0.8,
  },
};

/** Total fill-failure probability for an opportunity with `expectedNetBps` of expected net. */
export function fillFailureProbFor(cfg: PaperChainConfig, expectedNetBps: number): number {
  const raw = cfg.fillFailureProb + cfg.fillFailureSlopePerBps * Math.max(0, expectedNetBps);
  return Math.min(cfg.maxFillFailureProb, Math.max(0, raw));
}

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
  /** Most recent trades kept in memory (`trades()`); metrics cover every trade regardless. */
  maxTradeLog: z.number().int().positive().max(100_000).default(10_000),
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
