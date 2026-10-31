import { FEATURE_NAMES, type FeatureName } from './names.js';

/** One-line descriptions used in the LLM market digest so the model knows what each feature means. */
export const FEATURE_DESCRIPTIONS: Readonly<Record<FeatureName, string>> = {
  spread_bps:
    'Gross spread (bps) between sell-venue effective sell price and buy-venue effective buy price now',
  net_bps:
    'Net profit (bps of notional) after LP/taker fees, impact, network fees and rebalancing, now',
  spread_z_20: 'Z-score of the current gross spread against the last 20 samples of this venue pair',
  spread_mean_5: 'Mean gross spread (bps) over the last 5 samples of this venue pair',
  mid_ret_1: 'Pair reference-mid return over the last sample (bps)',
  mid_ret_5: 'Pair reference-mid return over the last 5 samples (bps)',
  vol_20: 'Standard deviation of 1-sample mid returns over the last 20 samples (bps)',
  gas_bps: 'Network fees of both legs as bps of the notional',
  hour_utc: 'Hour of day in UTC (fractional, 0-24)',
  secs_since_last_opp: 'Seconds since this venue pair last showed net_bps > 0 (3600 if unknown)',
  quote_age_ms: 'Age (ms) of the older of the two quotes',
  lr_pred_bps: 'Current ridge-regression prediction of realised net bps (0 when no model yet)',
};

export function describeFeatures(): Readonly<Record<FeatureName, string>> {
  return FEATURE_DESCRIPTIONS;
}

/** Digest-ready lines: `name: description`. */
export function describeFeatureLines(): string[] {
  return FEATURE_NAMES.map((name) => `${name}: ${FEATURE_DESCRIPTIONS[name]}`);
}
