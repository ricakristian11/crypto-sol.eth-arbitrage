import { canonicalJson, fnv1a32, type MarketDigest, type PatternRule } from '@arb/core';
import { z } from 'zod';
import { createCostMeter, type CostMeter, type CostMeterState } from './cost.js';
import { MinerBusyError, MinerConfigError, UnknownModelError } from './errors.js';
import {
  DEFAULT_MODEL,
  MODEL_IDS,
  getModel,
  listModels,
  type ModelId,
  type ModelInfo,
} from './models.js';
import { parseDigest } from './prompt.js';
import { createAnthropicProvider, type AnthropicStreamClient } from './providers/anthropic.js';
import { createMockProvider } from './providers/mock.js';
import {
  EFFORTS,
  PROVIDER_NAMES,
  noopLogger,
  type DigestWindow,
  type Effort,
  type Logger,
  type MiningProvider,
  type ProviderMineResult,
  type ProviderName,
  type RefusalInfo,
  type RejectedProposal,
  type TokenUsage,
} from './types.js';

export const DEFAULT_DAILY_BUDGET_USD = 5;
export const DEFAULT_MAX_RULES_PER_RUN = 5;
export const DEFAULT_EFFORT: Effort = 'high';

export const MinerConfigSchema = z.strictObject({
  provider: z.enum(PROVIDER_NAMES),
  model: z.enum(MODEL_IDS).default(DEFAULT_MODEL),
  effort: z.enum(EFFORTS).default(DEFAULT_EFFORT),
  dailyBudgetUsd: z
    .number()
    .refine((v) => Number.isFinite(v) && v >= 0, { error: 'must be a finite number >= 0' })
    .default(DEFAULT_DAILY_BUDGET_USD),
  maxRulesPerRun: z.int().min(1).max(50).default(DEFAULT_MAX_RULES_PER_RUN),
  apiKey: z.string().min(1).optional(),
});
export type MinerConfig = z.infer<typeof MinerConfigSchema>;
export type MinerConfigInput = z.input<typeof MinerConfigSchema>;

export interface MinerDeps {
  /** Injected Anthropic client (tests); ignored by the mock provider. */
  client?: AnthropicStreamClient;
  /** Full provider override (tests). */
  provider?: MiningProvider;
  clock?: () => number;
  logger?: Logger;
  /**
   * Today's spend as an earlier process saved it (validate it with `CostMeterStateSchema` first). It is
   * resumed only while its day is the current UTC day, so a restart does not reset the daily budget.
   */
  initialSpend?: CostMeterState;
  /** Called after every metered call with the state to persist; must not throw. */
  onSpend?: (state: CostMeterState) => void;
  /** SDK retries before a response arrives (anthropic provider). */
  maxRetries?: number;
  /** Wall-clock deadline of one run in ms (anthropic provider); see `DEFAULT_TIMEOUT_MS`. */
  timeoutMs?: number;
}

export interface MineOverrides {
  model?: string;
  effort?: Effort;
}

export interface MiningResult {
  /** `run_` + FNV-1a of the digest content: identical digests share a run id. */
  runId: string;
  provider: ProviderName;
  requestedModel: ModelId;
  /** Model that produced the response (differs from `requestedModel` after a server-side fallback). */
  model: string;
  effort: Effort;
  window: DigestWindow;
  ts: number;
  rules: PatternRule[];
  rejected: RejectedProposal[];
  /** Valid rules beyond `maxRulesPerRun` that were dropped. */
  dropped: number;
  refused: RefusalInfo | null;
  usage: TokenUsage;
  costUsd: number;
  notes: string;
  servedByFallback: boolean;
}

export interface Miner {
  readonly config: MinerConfig;
  readonly provider: ProviderName;
  mine(digest: MarketDigest, overrides?: MineOverrides): Promise<MiningResult>;
  listModels(): ModelInfo[];
  spentTodayUsd(): number;
  remainingTodayUsd(): number;
}

/**
 * Pure helper for the API's environment gate: the miner may only exist in dev and beta. Prod must not
 * even import this package (docs/ENVIRONMENTS.md), which the API enforces with a dynamic import.
 */
export function llmAllowedFor(appEnv: string): boolean {
  return appEnv === 'dev' || appEnv === 'beta';
}

export function digestRunId(digest: MarketDigest): string {
  return `run_${fnv1a32(canonicalJson(digest)).toString(16).padStart(8, '0')}`;
}

export function parseMinerConfig(input: unknown): MinerConfig {
  const parsed = MinerConfigSchema.safeParse(input);
  if (!parsed.success) {
    throw new MinerConfigError(
      `invalid miner config: ${parsed.error.issues
        .map((i) => `${i.path.map((p) => String(p)).join('.')}: ${i.message}`)
        .join('; ')}`,
    );
  }
  return parsed.data;
}

function buildProvider(config: MinerConfig, deps: MinerDeps, meter: CostMeter): MiningProvider {
  if (deps.provider !== undefined) return deps.provider;
  switch (config.provider) {
    case 'mock':
      return createMockProvider();
    case 'anthropic':
      return createAnthropicProvider({
        costMeter: meter,
        client: deps.client,
        apiKey: config.apiKey,
        maxRetries: deps.maxRetries,
        timeoutMs: deps.timeoutMs,
        logger: deps.logger,
      });
  }
}

export function createMiner(input: MinerConfigInput, deps: MinerDeps = {}): Miner {
  const config = parseMinerConfig(input);
  const logger = deps.logger ?? noopLogger;
  const clock = deps.clock ?? Date.now;
  const meter = createCostMeter({
    dailyBudgetUsd: config.dailyBudgetUsd,
    clock,
    initial: deps.initialSpend,
    onRecord: deps.onSpend,
  });
  const provider = buildProvider(config, deps, meter);
  let inFlight = false;

  return {
    config,
    provider: provider.name,
    listModels,
    spentTodayUsd: () => meter.spentToday(),
    remainingTodayUsd: () => meter.remainingToday(),
    async mine(rawDigest, overrides = {}) {
      if (inFlight) throw new MinerBusyError();
      inFlight = true;
      try {
        const digest = parseDigest(rawDigest);
        const modelId = overrides.model ?? config.model;
        const model = getModel(modelId); // throws UnknownModelError outside the allow-list
        const effort = overrides.effort ?? config.effort;
        const runId = digestRunId(digest);
        const window: DigestWindow = {
          chain: digest.chain,
          fromTs: digest.fromTs,
          toTs: digest.toTs,
          windowSamples: digest.windowSamples,
        };
        logger.info(
          { runId, provider: provider.name, model: model.id, effort, ...window },
          'llm mining run started',
        );
        const result: ProviderMineResult = await provider.mine({ model, digest, effort });
        const rules = result.rules.slice(0, config.maxRulesPerRun);
        const dropped = result.rules.length - rules.length;
        logger.info(
          {
            runId,
            model: result.model,
            rules: rules.length,
            rejected: result.rejected.length,
            dropped,
            costUsd: result.costUsd,
            servedByFallback: result.servedByFallback,
            refused: result.refused !== null,
          },
          'llm mining run finished',
        );
        return {
          runId,
          provider: provider.name,
          requestedModel: model.id,
          model: result.model,
          effort,
          window,
          ts: clock(),
          rules,
          rejected: result.rejected,
          dropped,
          refused: result.refused,
          usage: result.usage,
          costUsd: result.costUsd,
          notes: result.notes,
          servedByFallback: result.servedByFallback,
        };
      } finally {
        inFlight = false;
      }
    },
  };
}

export { UnknownModelError };
