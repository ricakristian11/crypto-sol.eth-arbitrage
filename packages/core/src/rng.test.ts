import { describe, expect, it } from 'vitest';
import { createRng, fnv1a32, seedFromString } from './rng.js';

describe('createRng (mulberry32)', () => {
  it('is deterministic for a seed and differs across seeds', () => {
    const a = createRng(42);
    const b = createRng(42);
    const c = createRng(43);
    const sa = Array.from({ length: 10 }, () => a.next());
    const sb = Array.from({ length: 10 }, () => b.next());
    const sc = Array.from({ length: 10 }, () => c.next());
    expect(sa).toEqual(sb);
    expect(sa).not.toEqual(sc);
    expect(sa[0]).toMatchInlineSnapshot('0.6011037519201636');
  });

  it('produces values in [0, 1) with a sensible mean', () => {
    const rng = createRng(1);
    let sum = 0;
    for (let i = 0; i < 10_000; i += 1) {
      const v = rng.next();
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThan(1);
      sum += v;
    }
    expect(sum / 10_000).toBeCloseTo(0.5, 1);
  });

  it('normal() has roughly unit variance and exp() the right mean', () => {
    const rng = createRng(7);
    const n = 20_000;
    let s = 0;
    let s2 = 0;
    let e = 0;
    for (let i = 0; i < n; i += 1) {
      const z = rng.normal();
      s += z;
      s2 += z * z;
      e += rng.exp(2);
    }
    expect(s / n).toBeCloseTo(0, 1);
    expect(s2 / n).toBeCloseTo(1, 1);
    expect(e / n).toBeCloseTo(0.5, 1);
    expect(rng.normal(10, 0)).toBe(10);
  });

  it('pick, int, uniform, chance and fork behave', () => {
    const rng = createRng(3);
    const items = ['a', 'b', 'c'] as const;
    for (let i = 0; i < 50; i += 1) {
      expect(items).toContain(rng.pick(items));
      const k = rng.int(2, 5);
      expect(k).toBeGreaterThanOrEqual(2);
      expect(k).toBeLessThan(5);
      const u = rng.uniform(-1, 1);
      expect(u).toBeGreaterThanOrEqual(-1);
      expect(u).toBeLessThan(1);
    }
    expect(rng.chance(0)).toBe(false);
    expect(rng.chance(1)).toBe(true);
    expect(() => rng.pick([])).toThrow(RangeError);
    expect(() => rng.int(5, 5)).toThrow(RangeError);
    expect(() => rng.exp(0)).toThrow(RangeError);
    expect(() => createRng(Number.NaN)).toThrow(RangeError);
    const f1 = createRng(9).fork();
    const f2 = createRng(9).fork();
    expect(f1.next()).toBe(f2.next());
  });
});

describe('fnv1a32', () => {
  it('matches known vectors and seeds strings', () => {
    expect(fnv1a32('')).toBe(0x811c9dc5);
    expect(fnv1a32('a')).toBe(0xe40c292c);
    expect(seedFromString('solana')).toBe(fnv1a32('solana'));
  });
});
