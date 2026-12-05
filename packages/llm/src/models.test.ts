import { describe, expect, it } from 'vitest';
import { UnknownModelError } from './errors.js';
import {
  CACHE_WRITE_MULTIPLIER,
  CONSERVATIVE_PRICING,
  DEFAULT_MODEL,
  FALLBACK_ONLY_PRICING,
  MODELS,
  MODEL_IDS,
  PRICING_AS_OF,
  findModel,
  findPricing,
  getModel,
  isAllowedModel,
  listModels,
} from './models.js';

describe('model allow-list', () => {
  it('contains exactly the seven documented models with the November 2026 prices', () => {
    expect(MODEL_IDS).toEqual([
      'claude-opus-5-5',
      'claude-sonnet-5-5',
      'claude-haiku-5-5',
      'claude-fable-5-2',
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
      'claude-fable-5-2': [8, 40, 0.2, true],
      'claude-fable-5-1': [10, 50, 0.25, true],
      'claude-opus-5': [5, 25, 0.5, true],
      'claude-sonnet-5': [2, 10, 0.2, false],
    });
    for (const m of MODELS) {
      expect(m.asOf).toBe(PRICING_AS_OF);
      expect(m.label.length).toBeGreaterThan(0);
      expect(m.notes.length).toBeGreaterThan(0);
    }
    expect(PRICING_AS_OF).toBe('2026-11');
    expect(CACHE_WRITE_MULTIPLIER).toBe(1.25);
  });

  it('defaults to Opus 5.5 and documents the Fable constraints', () => {
    expect(DEFAULT_MODEL).toBe('claude-opus-5-5');
    expect(MODELS.map((m) => m.label)).toEqual([
      'Claude Opus 5.5',
      'Claude Sonnet 5.5',
      'Claude Haiku 5.5',
      'Claude Fable 5.2',
      'Claude Fable 5.1 (previous generation)',
      'Claude Opus 5 (previous generation)',
      'Claude Sonnet 5 (previous generation)',
    ]);
    const current = getModel('claude-fable-5-2');
    expect(current.notes).toMatch(/^Most capable/);
    expect(current.notes).toMatch(/30-day/);
    expect(current.notes).toMatch(/CMEK/);
    const previous = getModel('claude-fable-5-1');
    expect(previous.notes).toMatch(/^Previous generation/);
    expect(previous.notes).not.toMatch(/[Mm]ost capable/);
    expect(previous.notes).toMatch(/30-day/);
    expect(getModel('claude-haiku-5-5').notes).toMatch(/[Nn]o server-side fallback/);
  });

  it('prices the fallback-only serving model and has a conservative row for unknown ones', () => {
    // claude-opus-4-8 is a permitted server-side fallback target but must stay unselectable.
    expect(FALLBACK_ONLY_PRICING).toEqual({
      'claude-opus-4-8': { inputUsdPerMTok: 5, outputUsdPerMTok: 25, cacheReadUsdPerMTok: 0.5 },
    });
    for (const id of Object.keys(FALLBACK_ONLY_PRICING)) expect(isAllowedModel(id)).toBe(false);
    expect(findPricing('claude-opus-4-8')).toBe(FALLBACK_ONLY_PRICING['claude-opus-4-8']);
    expect(findPricing('claude-sonnet-5')).toBe(getModel('claude-sonnet-5'));
    expect(findPricing('claude-next-9')).toBeUndefined();
    expect(findPricing('toString')).toBeUndefined();
    expect(CONSERVATIVE_PRICING).toEqual({
      inputUsdPerMTok: 10,
      outputUsdPerMTok: 50,
      cacheReadUsdPerMTok: 0.5,
    });
  });

  it('isAllowedModel / getModel / findModel', () => {
    expect(isAllowedModel('claude-opus-5-5')).toBe(true);
    expect(isAllowedModel('claude-fable-5-2')).toBe(true);
    expect(isAllowedModel('claude-fable-5-1')).toBe(true);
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
