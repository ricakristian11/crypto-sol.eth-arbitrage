import { describe, expect, it } from 'vitest';
import { createCostMeter, estimateCostUsd, usageFromResponse, zeroUsage } from './cost.js';
import { BudgetExceededError } from './errors.js';
import { getModel } from './models.js';

const usage = {
  inputTokens: 1000,
  outputTokens: 500,
  cacheReadInputTokens: 2000,
  cacheCreationInputTokens: 100,
};

describe('cost estimate', () => {
  it('matches the price table (cache reads at the cache price, writes at 1.25x input)', () => {
    // opus 5.5: 1000*4 + 500*20 + 2000*0.20 + 100*4*1.25 = 4000 + 10000 + 400 + 500 = 14900 micro-USD
    expect(estimateCostUsd(usage, getModel('claude-opus-5-5'))).toBeCloseTo(0.0149, 10);
    // haiku 5.5: 1000*0.1 + 500*0.5 + 2000*0.01 + 100*0.1*1.25 = 100 + 250 + 20 + 12.5
    expect(estimateCostUsd(usage, getModel('claude-haiku-5-5'))).toBeCloseTo(0.0003825, 12);
    // fable 5.1: 1000*10 + 500*50 + 2000*0.25 + 100*10*1.25 = 10000 + 25000 + 500 + 1250
    expect(estimateCostUsd(usage, getModel('claude-fable-5-1'))).toBeCloseTo(0.03675, 10);
    // fable 5.2: 1000*8 + 500*40 + 2000*0.20 + 100*8*1.25 = 8000 + 20000 + 400 + 1000
    expect(estimateCostUsd(usage, getModel('claude-fable-5-2'))).toBeCloseTo(0.0294, 10);
    // sonnet 5.5 reads the cache at $0.10/MTok (half of Sonnet 5): 1000*2 + 500*10 + 2000*0.10 + 100*2*1.25
    expect(estimateCostUsd(usage, getModel('claude-sonnet-5-5'))).toBeCloseTo(0.00745, 10);
    // sonnet 5: same prices except cache reads at $0.20/MTok
    expect(estimateCostUsd(usage, getModel('claude-sonnet-5'))).toBeCloseTo(0.00765, 10);
    expect(estimateCostUsd(zeroUsage(), getModel('claude-opus-5'))).toBe(0);
    expect(() =>
      estimateCostUsd({ ...usage, outputTokens: -1 }, getModel('claude-opus-5-5')),
    ).toThrow(RangeError);
  });

  it('maps response usage with null cache counters to zeros', () => {
    expect(
      usageFromResponse({
        input_tokens: 10,
        output_tokens: 20,
        cache_read_input_tokens: null,
        cache_creation_input_tokens: 30,
      }),
    ).toEqual({
      inputTokens: 10,
      outputTokens: 20,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 30,
    });
  });
});

describe('CostMeter', () => {
  it('records spend, reports the remainder and throws once the budget is spent', () => {
    let now = Date.UTC(2026, 9, 31, 12, 0, 0);
    const meter = createCostMeter({ dailyBudgetUsd: 0.03, clock: () => now });
    expect(meter.remainingToday()).toBe(0.03);
    meter.ensureBudget();
    expect(meter.record(usage, 'claude-opus-5-5')).toBeCloseTo(0.0149, 10);
    expect(meter.spentToday()).toBeCloseTo(0.0149, 10);
    expect(meter.callsToday()).toBe(1);
    expect(meter.remainingToday()).toBeCloseTo(0.0151, 10);
    meter.ensureBudget(0.01);
    expect(() => meter.ensureBudget(0.02)).toThrow(BudgetExceededError);
    meter.record(usage, getModel('claude-opus-5-5'));
    expect(meter.spentToday()).toBeCloseTo(0.0298, 10);
    meter.record(usage, 'claude-opus-5-5');
    expect(meter.remainingToday()).toBe(0);
    let caught: unknown;
    try {
      meter.ensureBudget();
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(BudgetExceededError);
    const err = caught as BudgetExceededError;
    expect(err.budgetUsd).toBe(0.03);
    expect(err.spentUsd).toBeCloseTo(0.0447, 10);
    expect(err.projectedUsd).toBe(0);
    expect(err.message).toMatch(/daily LLM budget exhausted/);
    now += 1;
    expect(() => meter.ensureBudget()).toThrow(BudgetExceededError);
  });

  it('resets at 00:00 UTC, not on a local day boundary', () => {
    let now = Date.UTC(2026, 9, 31, 23, 59, 59, 999);
    const meter = createCostMeter({ dailyBudgetUsd: 1, clock: () => now });
    meter.record({ ...usage, outputTokens: 50_000 }, 'claude-fable-5-1');
    expect(meter.spentToday()).toBeGreaterThan(1);
    expect(() => meter.ensureBudget()).toThrow(BudgetExceededError);
    now += 1; // 2026-11-01T00:00:00.000Z
    expect(meter.spentToday()).toBe(0);
    expect(meter.callsToday()).toBe(0);
    expect(meter.remainingToday()).toBe(1);
    meter.ensureBudget(0.5);
  });

  it('records an already priced amount as one call (multi-attempt responses, abandoned requests)', () => {
    const meter = createCostMeter({ dailyBudgetUsd: 1, clock: () => Date.UTC(2026, 9, 31, 12) });
    expect(meter.recordUsd(0.257)).toBe(0.257);
    expect(meter.spentToday()).toBeCloseTo(0.257, 10);
    expect(meter.callsToday()).toBe(1);
    expect(() => meter.recordUsd(-0.01)).toThrow(RangeError);
    expect(() => meter.recordUsd(Number.NaN)).toThrow(RangeError);
    expect(meter.callsToday()).toBe(1);
    // rates without an allow-list entry (a fallback-only serving model) can be estimated directly
    expect(
      meter.estimate(usage, { inputUsdPerMTok: 5, outputUsdPerMTok: 25, cacheReadUsdPerMTok: 0.5 }),
    ).toBeCloseTo(0.019125, 10);
  });

  it('validates its inputs', () => {
    expect(() => createCostMeter({ dailyBudgetUsd: Number.NaN })).toThrow(RangeError);
    expect(() => createCostMeter({ dailyBudgetUsd: -1 })).toThrow(RangeError);
    const meter = createCostMeter({ dailyBudgetUsd: 1 });
    expect(() => meter.ensureBudget(-1)).toThrow(RangeError);
    expect(() => meter.estimate(usage, 'claude-opus-4-8' as 'claude-opus-5')).toThrow(
      /not in the allow-list/,
    );
  });
});
