import { describe, expect, it } from 'vitest';
import { UnknownModelError } from './errors.js';
import {
  CACHE_WRITE_MULTIPLIER,
  DEFAULT_MODEL,
  MODELS,
  MODEL_IDS,
  PRICING_AS_OF,
  findModel,
  getModel,
  isAllowedModel,
  listModels,
} from './models.js';

describe('model allow-list', () => {
  it('contains exactly the six documented models with the October 2026 prices', () => {
    expect(MODEL_IDS).toEqual([
      'claude-opus-5-5',
      'claude-sonnet-5-5',
      'claude-haiku-5-5',
      'claude-fable-5-1',
      'claude-opus-5',
      'claude-sonnet-5',
    ]);
    expect(MODELS.map((m) => m.id)).toEqual([...MODEL_IDS]);
    const table = Object.fromEntries(
      MODELS.map((m) => [
        m.id,
        [m.inputUsdPerMTok, m.outputUsdPerMTok, m.cacheReadUsdPerMTok, m.supportsServerFallback],
      ]),
    );
    expect(table).toEqual({
      'claude-opus-5-5': [4, 20, 0.2, true],
      'claude-sonnet-5-5': [2, 10, 0.1, true],
      'claude-haiku-5-5': [0.1, 0.5, 0.01, false],
      'claude-fable-5-1': [10, 50, 0.25, true],
      'claude-opus-5': [5, 25, 0.5, true],
      'claude-sonnet-5': [2, 10, 0.2, false],
    });
    for (const m of MODELS) {
      expect(m.asOf).toBe(PRICING_AS_OF);
      expect(m.label.length).toBeGreaterThan(0);
      expect(m.notes.length).toBeGreaterThan(0);
    }
    expect(PRICING_AS_OF).toBe('2026-10');
    expect(CACHE_WRITE_MULTIPLIER).toBe(1.25);
  });

  it('defaults to Opus 5.5 and documents the Fable retention requirement', () => {
    expect(DEFAULT_MODEL).toBe('claude-opus-5-5');
    expect(getModel('claude-fable-5-1').notes).toMatch(/30-day/);
    expect(getModel('claude-haiku-5-5').notes).toMatch(/[Nn]o server-side fallback/);
  });

  it('isAllowedModel / getModel / findModel', () => {
    expect(isAllowedModel('claude-opus-5-5')).toBe(true);
    expect(isAllowedModel('claude-opus-4-8')).toBe(false);
    expect(isAllowedModel(42)).toBe(false);
    expect(isAllowedModel(undefined)).toBe(false);
    expect(findModel('claude-opus-4-8')).toBeUndefined();
    expect(() => getModel('claude-opus-4-8')).toThrow(UnknownModelError);
    expect(() => getModel('claude-opus-4-8')).toThrow(/not in the allow-list/);
    const copy = listModels();
    expect(copy).toEqual(MODELS);
    expect(copy[0]).not.toBe(MODELS[0]);
  });
});
