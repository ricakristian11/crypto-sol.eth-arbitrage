import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PAPER_CHAIN_CONFIG,
  DEFAULT_PAPER_CONFIG,
  PaperConfigSchema,
  fillFailureProbFor,
  parsePaperConfig,
} from './config.js';

describe('paper config', () => {
  it('has the documented defaults', () => {
    expect(DEFAULT_PAPER_CONFIG).toMatchObject({
      notionalUsd: 1_000,
      minNetBps: 5,
      autoTrade: true,
      seedQuoteUsd: 5_000,
      seedBaseUsd: 5_000,
      rebalanceCostBps: 2,
      maxEquityCurvePoints: 500,
      maxLastTrades: 50,
    });
    expect(DEFAULT_PAPER_CONFIG.chains).toEqual(DEFAULT_PAPER_CHAIN_CONFIG);
    expect(DEFAULT_PAPER_CHAIN_CONFIG.solana).toEqual({
      latencyMs: 600,
      fillFailureProb: 0.25,
      fillFailureSlopePerBps: 0.01,
      maxFillFailureProb: 0.55,
    });
    expect(DEFAULT_PAPER_CHAIN_CONFIG.ethereum).toEqual({
      latencyMs: 12_000,
      fillFailureProb: 0.4,
      fillFailureSlopePerBps: 0.015,
      maxFillFailureProb: 0.8,
    });
    expect(parsePaperConfig()).toEqual(DEFAULT_PAPER_CONFIG);
  });

  it('merges partial overrides and rejects invalid values', () => {
    const c = parsePaperConfig({
      notionalUsd: 250,
      chains: { solana: { latencyMs: 1_000, fillFailureProb: 0 } },
    });
    expect(c.notionalUsd).toBe(250);
    expect(c.chains.solana).toEqual({
      latencyMs: 1_000,
      fillFailureProb: 0,
      fillFailureSlopePerBps: 0,
      maxFillFailureProb: 1,
    });
    expect(c.chains.ethereum).toEqual(DEFAULT_PAPER_CHAIN_CONFIG.ethereum);
    expect(() => parsePaperConfig({ notionalUsd: 0 })).toThrow();
    expect(() =>
      parsePaperConfig({ chains: { solana: { latencyMs: -1, fillFailureProb: 0 } } }),
    ).toThrow();
    expect(() =>
      parsePaperConfig({ chains: { solana: { latencyMs: 1, fillFailureProb: 1.5 } } }),
    ).toThrow();
    expect(PaperConfigSchema.safeParse({ maxLastTrades: 0 }).success).toBe(false);
  });

  it('fillFailureProbFor grows with the expected net and is capped', () => {
    const cfg = {
      latencyMs: 0,
      fillFailureProb: 0.1,
      fillFailureSlopePerBps: 0.01,
      maxFillFailureProb: 0.5,
    };
    expect(fillFailureProbFor(cfg, -5)).toBeCloseTo(0.1, 12);
    expect(fillFailureProbFor(cfg, 0)).toBeCloseTo(0.1, 12);
    expect(fillFailureProbFor(cfg, 10)).toBeCloseTo(0.2, 12);
    expect(fillFailureProbFor(cfg, 100)).toBe(0.5);
    expect(fillFailureProbFor({ ...cfg, maxFillFailureProb: 0.05 }, 0)).toBe(0.05);
    expect(fillFailureProbFor(DEFAULT_PAPER_CHAIN_CONFIG.solana, 10)).toBeCloseTo(0.35, 12);
    expect(fillFailureProbFor(DEFAULT_PAPER_CHAIN_CONFIG.solana, 100)).toBe(0.55);
    expect(fillFailureProbFor(DEFAULT_PAPER_CHAIN_CONFIG.ethereum, 40)).toBe(0.8);
  });
});
