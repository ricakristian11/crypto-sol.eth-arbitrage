import { BudgetExceededError } from './errors.js';
import { CACHE_WRITE_MULTIPLIER, getModel, type ModelId, type ModelPricing } from './models.js';
import type { TokenUsage } from './types.js';

export interface CostMeterOptions {
  dailyBudgetUsd: number;
  /** Milliseconds since the epoch; defaults to `Date.now`. Budgets reset at 00:00 UTC. */
  clock?: () => number;
}

export interface CostMeter {
  readonly dailyBudgetUsd: number;
  /** USD for the given usage at the model's list prices (cache writes at 1.25x input). */
  estimate(usage: TokenUsage, model: ModelPricing | ModelId): number;
  /** Adds the usage to today's spend and returns its cost. */
  record(usage: TokenUsage, model: ModelPricing | ModelId): number;
  /**
   * Adds an already priced amount to today's spend as one call and returns it: a response billed over
   * several attempts (`usage.iterations`), or the pessimistic estimate of an abandoned request.
   */
  recordUsd(costUsd: number): number;
  spentToday(): number;
  remainingToday(): number;
  callsToday(): number;
  /**
   * Throws `BudgetExceededError` when today's spend has reached the budget, or when the projected cost
   * of the next call would exceed it (docs/SECURITY.md 3.7: checked before each request).
   */
  ensureBudget(projectedUsd?: number): void;
}

const MS_PER_DAY = 86_400_000;

export function zeroUsage(): TokenUsage {
  return { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 };
}

/** `response.usage` → `TokenUsage` (nullable cache counters become 0). */
export function usageFromResponse(usage: {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens: number | null;
  cache_creation_input_tokens: number | null;
}): TokenUsage {
  return {
    inputTokens: usage.input_tokens,
    outputTokens: usage.output_tokens,
    cacheReadInputTokens: usage.cache_read_input_tokens ?? 0,
    cacheCreationInputTokens: usage.cache_creation_input_tokens ?? 0,
  };
}

function nonNegative(n: number, what: string): number {
  if (!Number.isFinite(n) || n < 0) throw new RangeError(`${what} must be a finite number >= 0`);
  return n;
}

export function estimateCostUsd(usage: TokenUsage, model: ModelPricing): number {
  const input = nonNegative(usage.inputTokens, 'inputTokens') * model.inputUsdPerMTok;
  const output = nonNegative(usage.outputTokens, 'outputTokens') * model.outputUsdPerMTok;
  const cacheRead =
    nonNegative(usage.cacheReadInputTokens, 'cacheReadInputTokens') * model.cacheReadUsdPerMTok;
  const cacheWrite =
    nonNegative(usage.cacheCreationInputTokens, 'cacheCreationInputTokens') *
    model.inputUsdPerMTok *
    CACHE_WRITE_MULTIPLIER;
  return (input + output + cacheRead + cacheWrite) / 1_000_000;
}

export function createCostMeter(options: CostMeterOptions): CostMeter {
  const budget = options.dailyBudgetUsd;
  if (!Number.isFinite(budget) || budget < 0)
    throw new RangeError('dailyBudgetUsd must be a finite number >= 0');
  const clock = options.clock ?? Date.now;
  let day = Number.NaN;
  let spent = 0;
  let calls = 0;

  const roll = (): void => {
    const today = Math.floor(clock() / MS_PER_DAY);
    if (today !== day) {
      day = today;
      spent = 0;
      calls = 0;
    }
  };
  const resolve = (model: ModelPricing | ModelId): ModelPricing =>
    typeof model === 'string' ? getModel(model) : model;
  const add = (costUsd: number): number => {
    roll();
    spent += costUsd;
    calls += 1;
    return costUsd;
  };

  return {
    dailyBudgetUsd: budget,
    estimate: (usage, model) => estimateCostUsd(usage, resolve(model)),
    record: (usage, model) => add(estimateCostUsd(usage, resolve(model))),
    recordUsd: (costUsd) => add(nonNegative(costUsd, 'costUsd')),
    spentToday: () => {
      roll();
      return spent;
    },
    remainingToday: () => {
      roll();
      return Math.max(0, budget - spent);
    },
    callsToday: () => {
      roll();
      return calls;
    },
    ensureBudget: (projectedUsd = 0) => {
      roll();
      const projected = nonNegative(projectedUsd, 'projectedUsd');
      if (spent >= budget || spent + projected > budget)
        throw new BudgetExceededError(spent, budget, projected);
    },
  };
}
