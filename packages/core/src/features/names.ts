/** Closed set of feature names: the LLM may only reference these (ARCHITECTURE §3.6). */
export const FEATURE_NAMES = [
  'spread_bps',
  'net_bps',
  'spread_z_20',
  'spread_mean_5',
  'mid_ret_1',
  'mid_ret_5',
  'vol_20',
  'gas_bps',
  'hour_utc',
  'secs_since_last_opp',
  'quote_age_ms',
  'lr_pred_bps',
] as const;

export type FeatureName = (typeof FEATURE_NAMES)[number];

export type FeatureVector = Record<FeatureName, number>;

/** Features the ridge regression must not use as inputs (its own output, for one). */
export const REGRESSION_EXCLUDED: readonly FeatureName[] = ['lr_pred_bps'];

export const REGRESSION_FEATURES: readonly FeatureName[] = FEATURE_NAMES.filter(
  (name) => !REGRESSION_EXCLUDED.includes(name),
);

export function isFeatureName(value: unknown): value is FeatureName {
  return typeof value === 'string' && (FEATURE_NAMES as readonly string[]).includes(value);
}

export function emptyFeatureVector(): FeatureVector {
  const out: Partial<FeatureVector> = {};
  for (const name of FEATURE_NAMES) out[name] = 0;
  return out as FeatureVector;
}

/** Feature vector → dense array in FEATURE order (`names` defaults to all features). */
export function featuresToArray(
  features: FeatureVector,
  names: readonly FeatureName[] = FEATURE_NAMES,
): number[] {
  return names.map((name) => features[name]);
}
