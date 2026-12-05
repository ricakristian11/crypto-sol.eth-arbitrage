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

/**
 * Features the ridge regression must not use as inputs:
 * - `lr_pred_bps` is its own output;
 * - `hour_utc` wraps from 23.99 to 0 once a day. The model is fitted on a trailing window that spans
 *   minutes to an hour, where the column's std is a fraction of an hour, so a linear input is hundreds
 *   of sigma out at 00:00 UTC (and acts as a time-trend regressor the rest of the day). It stays a rule
 *   feature: a threshold on the hour is well defined.
 */
export const REGRESSION_EXCLUDED: readonly FeatureName[] = ['lr_pred_bps', 'hour_utc'];

export const REGRESSION_FEATURES: readonly FeatureName[] = FEATURE_NAMES.filter(
  (name) => !REGRESSION_EXCLUDED.includes(name),
);

/** Features a mined rule is told it may reference (the digest's `features`): all but the model's own output. */
export const RULE_FEATURES: readonly FeatureName[] = FEATURE_NAMES.filter(
  (name) => name !== 'lr_pred_bps',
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
