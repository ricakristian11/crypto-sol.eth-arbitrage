import type { Chain, MarketDigest, PatternRule } from '@arb/core';
import type { ModelInfo } from './models.js';

/** pino-compatible subset: (obj, msg). The API injects its pino instance; tests use the noop. */
export interface Logger {
  debug(obj: object, msg?: string): void;
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
}

export const noopLogger: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

/** `output_config.effort` levels the miner exposes (docs/ENVIRONMENTS.md `LLM_EFFORT`). */
export const EFFORTS = ['low', 'medium', 'high'] as const;
export type Effort = (typeof EFFORTS)[number];

export const PROVIDER_NAMES = ['anthropic', 'mock'] as const;
export type ProviderName = (typeof PROVIDER_NAMES)[number];

/**
 * Token counts of one request, as billed: `response.usage`, or the sum over `usage.iterations` when a
 * server-side fallback made more than one attempt.
 */
export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
}

/** A safety-classifier decline (`stop_reason === 'refusal'`), surfaced instead of thrown. */
export interface RefusalInfo {
  category: string | null;
  explanation: string | null;
}

/** A proposal that parsed structurally but failed the semantic rule validation in core. */
export interface RejectedProposal {
  /** Position in the model's `patterns` array. */
  index: number;
  reason: string;
}

export interface MineRequest {
  model: ModelInfo;
  digest: MarketDigest;
  effort: Effort;
}

export interface ProviderMineResult {
  /** Normalised rules (ids assigned server-side by `normalizeRule`), in the model's order. */
  rules: PatternRule[];
  rejected: RejectedProposal[];
  /** The model that produced the response (a fallback model when `servedByFallback`). */
  model: string;
  usage: TokenUsage;
  costUsd: number;
  notes: string;
  /** True when `usage.iterations` carries a `fallback_message` entry (server-side fallback served). */
  servedByFallback: boolean;
  refused: RefusalInfo | null;
}

export interface MiningProvider {
  readonly name: ProviderName;
  mine(request: MineRequest): Promise<ProviderMineResult>;
}

/** The digest window a mining run looked at, attached to every result for the audit log. */
export interface DigestWindow {
  chain: Chain;
  fromTs: number;
  toTs: number;
  windowSamples: number;
}
