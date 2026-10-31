/** Seeded PRNG (mulberry32). Every source of randomness in @arb/core goes through this interface. */
export interface Rng {
  readonly seed: number;
  /** Uniform in [0, 1). */
  next(): number;
  /** Uniform in [lo, hi). */
  uniform(lo: number, hi: number): number;
  /** Integer in [min, maxExclusive). */
  int(min: number, maxExclusive: number): number;
  /** Gaussian via Box–Muller. */
  normal(mean?: number, std?: number): number;
  /** Exponential with the given rate (mean 1/rate). */
  exp(rate?: number): number;
  /** Bernoulli trial. */
  chance(p: number): boolean;
  pick<T>(items: readonly T[]): T;
  /** Independent child generator derived from this one's stream. */
  fork(): Rng;
}

const TWO_32 = 4294967296;

export function createRng(seed: number): Rng {
  if (!Number.isFinite(seed)) throw new RangeError('rng seed must be finite');
  let a = Math.floor(seed) >>> 0;
  const next = (): number => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / TWO_32;
  };
  const rng: Rng = {
    seed,
    next,
    uniform: (lo, hi) => lo + (hi - lo) * next(),
    int: (min, maxExclusive) => {
      if (maxExclusive <= min) throw new RangeError('rng.int: empty range');
      return min + Math.floor(next() * (maxExclusive - min));
    },
    normal: (mean = 0, std = 1) => {
      const u1 = 1 - next();
      const u2 = next();
      return mean + std * Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
    },
    exp: (rate = 1) => {
      if (rate <= 0) throw new RangeError('rng.exp: rate must be > 0');
      return -Math.log(1 - next()) / rate;
    },
    chance: (p) => next() < p,
    pick: (items) => {
      if (items.length === 0) throw new RangeError('rng.pick: empty list');
      const item = items[Math.floor(next() * items.length)];
      if (item === undefined) throw new RangeError('rng.pick: index out of range');
      return item;
    },
    fork: () => createRng(Math.floor(next() * TWO_32)),
  };
  return rng;
}

/** FNV-1a 32-bit hash, usable as a seed derived from a string. */
export function fnv1a32(input: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

export function seedFromString(input: string): number {
  return fnv1a32(input);
}
