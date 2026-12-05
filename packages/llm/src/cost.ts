import { z } from 'zod';
import { BudgetExceededError } from './errors.js';
import { CACHE_WRITE_MULTIPLIER, getModel, type ModelId, type ModelPricing } from './models.js';
import type { TokenUsage } from './types.js';

/**
 * The meter's state for one UTC day, as a caller may persist it between process starts. Validate a
 * stored copy with this schema before passing it back as `initial`.
 */
export const CostMeterStateSchema = z.strictObject({
  /** UTC calendar day, `YYYY-MM-DD`. */
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  spentUsd: z.number().refine((v) => Number.isFinite(v) && v >= 0, {
    error: 'must be a finite number >= 0',
  }),
  calls: z.int().min(0),
});
export type CostMeterState = z.infer<typeof CostMeterStateSchema>;

export interface CostMeterOptions {
  dailyBudgetUsd: number;
  /** Milliseconds since the epoch; defaults to `Date.now`. Budgets reset at 00:00 UTC. */
  clock?: () => number;
  /**
   * A state saved by an earlier process. It is resumed only while its `day` is still the current UTC
   * day; otherwise the meter starts from zero. Without it a restart would hand out the daily budget again.
   */
  initial?: CostMeterState;
  /** Called after every recorded call with the state to persist. The meter does not catch its errors. */
  onRecord?: (state: CostMeterState) => void;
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
  /** Today's state (`initial` of a later meter). */
  snapshot(): CostMeterState;
  /**
   * Throws `BudgetExceededError` when today's spend has reached the budget, or when the projected cost
   * of the next call would exceed it (docs/SECURITY.md 3.7: checked before each request).
   */
  ensureBudget(projectedUsd?: number): void;
}

/** The UTC calendar day of an epoch-ms timestamp, `YYYY-MM-DD`. */
export function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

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
  const initial = options.initial;
  // `roll()` below discards the resumed state as soon as its day is no longer the current one.
  let day = initial?.day ?? '';
  let spent = initial === undefined ? 0 : nonNegative(initial.spentUsd, 'initial.spentUsd');
  let calls = initial === undefined ? 0 : nonNegative(initial.calls, 'initial.calls');

  const roll = (): void => {
    const today = utcDay(clock());
    if (today !== day) {
      day = today;
      spent = 0;
      calls = 0;
    }
  };
  const snapshot = (): CostMeterState => {
    roll();
    return { day, spentUsd: spent, calls };
  };
  const resolve = (model: ModelPricing | ModelId): ModelPricing =>
    typeof model === 'string' ? getModel(model) : model;
  const add = (costUsd: number): number => {
    roll();
    spent += costUsd;
    calls += 1;
    options.onRecord?.({ day, spentUsd: spent, calls });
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
    snapshot,
    ensureBudget: (projectedUsd = 0) => {
      roll();
      const projected = nonNegative(projectedUsd, 'projectedUsd');
      if (spent >= budget || spent + projected > budget)
        throw new BudgetExceededError(spent, budget, projected);
    },
  };
}
