import { UnknownModelError } from './errors.js';

/** Anthropic list prices used by the cost meter; keep in sync with docs/LLM_PATTERNS.md. */
export const PRICING_AS_OF = '2026-11' as const;

export const MODEL_TIERS = ['opus', 'sonnet', 'haiku', 'fable'] as const;
export type ModelTier = (typeof MODEL_TIERS)[number];

export const MODEL_IDS = [
  'claude-opus-5-5',
  'claude-sonnet-5-5',
  'claude-haiku-5-5',
  'claude-fable-5-2',
  'claude-fable-5-1',
  'claude-opus-5',
  'claude-sonnet-5',
] as const;
export type ModelId = (typeof MODEL_IDS)[number];

/** The per-token rates the cost meter needs (USD per million tokens). */
export interface ModelPricing {
  inputUsdPerMTok: number;
  outputUsdPerMTok: number;
  cacheReadUsdPerMTok: number;
}

export interface ModelInfo extends ModelPricing {
  id: ModelId;
  label: string;
  tier: ModelTier;
  /** Whether `fallbacks: "default"` (beta `server-side-fallback-2026-07-01`) is sent for this model. */
  supportsServerFallback: boolean;
  notes: string;
  asOf: typeof PRICING_AS_OF;
}

/** Cache writes (5-minute TTL) are billed at 1.25x the input price. */
export const CACHE_WRITE_MULTIPLIER = 1.25;

export const DEFAULT_MODEL: ModelId = 'claude-opus-5-5';

export const MODELS: readonly ModelInfo[] = [
  {
    id: 'claude-opus-5-5',
    label: 'Claude Opus 5.5',
    tier: 'opus',
    inputUsdPerMTok: 4,
    outputUsdPerMTok: 20,
    cacheReadUsdPerMTok: 0.2,
    supportsServerFallback: true,
    notes:
      'Default. Adaptive thinking is always on; its default effort is medium, so the miner sets effort explicitly.',
    asOf: PRICING_AS_OF,
  },
  {
    id: 'claude-sonnet-5-5',
    label: 'Claude Sonnet 5.5',
    tier: 'sonnet',
    inputUsdPerMTok: 2,
    outputUsdPerMTok: 10,
    cacheReadUsdPerMTok: 0.1,
    supportsServerFallback: true,
    notes:
      'Faster and cheaper than Opus; adaptive thinking on by default. Cache reads cost half of Sonnet 5.',
    asOf: PRICING_AS_OF,
  },
  {
    id: 'claude-haiku-5-5',
    label: 'Claude Haiku 5.5',
    tier: 'haiku',
    inputUsdPerMTok: 0.1,
    outputUsdPerMTok: 0.5,
    cacheReadUsdPerMTok: 0.01,
    supportsServerFallback: false,
    notes:
      'Cheapest, good for frequent re-mining. Prices apply to prompts up to 100K tokens. No server-side fallback: a refusal stays refused.',
    asOf: PRICING_AS_OF,
  },
  {
    id: 'claude-fable-5-2',
    label: 'Claude Fable 5.2',
    tier: 'fable',
    inputUsdPerMTok: 8,
    outputUsdPerMTok: 40,
    cacheReadUsdPerMTok: 0.2,
    supportsServerFallback: true,
    notes:
      'Most capable, opt-in. Thinking is always on (explicit thinking configs are rejected). Requires an organisation with 30-day data retention; not available under zero data retention. Structured outputs are unavailable in organisations that use customer-managed encryption keys (CMEK).',
    asOf: PRICING_AS_OF,
  },
  {
    id: 'claude-fable-5-1',
    label: 'Claude Fable 5.1 (previous generation)',
    tier: 'fable',
    inputUsdPerMTok: 10,
    outputUsdPerMTok: 50,
    cacheReadUsdPerMTok: 0.25,
    supportsServerFallback: true,
    notes:
      'Previous generation, kept for comparison; Claude Fable 5.2 is more capable and cheaper. Thinking is always on. Requires an organisation with 30-day data retention; structured outputs are unavailable under CMEK.',
    asOf: PRICING_AS_OF,
  },
  {
    id: 'claude-opus-5',
    label: 'Claude Opus 5 (previous generation)',
    tier: 'opus',
    inputUsdPerMTok: 5,
    outputUsdPerMTok: 25,
    cacheReadUsdPerMTok: 0.5,
    supportsServerFallback: true,
    notes: 'Previous generation, kept for comparison.',
    asOf: PRICING_AS_OF,
  },
  {
    id: 'claude-sonnet-5',
    label: 'Claude Sonnet 5 (previous generation)',
    tier: 'sonnet',
    inputUsdPerMTok: 2,
    outputUsdPerMTok: 10,
    cacheReadUsdPerMTok: 0.2,
    supportsServerFallback: false,
    notes: 'Previous generation, kept for comparison. No server-side fallback.',
    asOf: PRICING_AS_OF,
  },
];

/**
 * Price-only rows for models that can serve a response through server-side `fallbacks` but are not
 * selectable: the permitted fallback targets of the Opus and Fable models are `claude-opus-4-8` and
 * `claude-opus-5`, and `claude-sonnet-5` for Sonnet 5.5 (the latter two are in `MODELS`).
 */
export const FALLBACK_ONLY_PRICING: Readonly<Record<string, ModelPricing>> = {
  'claude-opus-4-8': { inputUsdPerMTok: 5, outputUsdPerMTok: 25, cacheReadUsdPerMTok: 0.5 },
};

/** The highest known rate per component: what a response from a model without a price row is charged. */
export const CONSERVATIVE_PRICING: ModelPricing = [
  ...MODELS,
  ...Object.values(FALLBACK_ONLY_PRICING),
].reduce<ModelPricing>(
  (max, row) => ({
    inputUsdPerMTok: Math.max(max.inputUsdPerMTok, row.inputUsdPerMTok),
    outputUsdPerMTok: Math.max(max.outputUsdPerMTok, row.outputUsdPerMTok),
    cacheReadUsdPerMTok: Math.max(max.cacheReadUsdPerMTok, row.cacheReadUsdPerMTok),
  }),
  { inputUsdPerMTok: 0, outputUsdPerMTok: 0, cacheReadUsdPerMTok: 0 },
);

/** Rates for any model that can appear in a response: allow-listed or fallback-only; else undefined. */
export function findPricing(id: string): ModelPricing | undefined {
  return (
    findModel(id) ??
    (Object.hasOwn(FALLBACK_ONLY_PRICING, id) ? FALLBACK_ONLY_PRICING[id] : undefined)
  );
}

export function isAllowedModel(id: unknown): id is ModelId {
  return typeof id === 'string' && (MODEL_IDS as readonly string[]).includes(id);
}

export function findModel(id: string): ModelInfo | undefined {
  return MODELS.find((m) => m.id === id);
}

export function getModel(id: string): ModelInfo {
  const model = findModel(id);
  if (model === undefined) throw new UnknownModelError(id);
  return model;
}

export function listModels(): ModelInfo[] {
  return MODELS.map((m) => ({ ...m }));
}
