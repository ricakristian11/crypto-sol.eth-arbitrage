import { describe, expect, it } from 'vitest';
import { describeFeatureLines, describeFeatures } from './describe.js';
import {
  FEATURE_NAMES,
  REGRESSION_EXCLUDED,
  REGRESSION_FEATURES,
  RULE_FEATURES,
  emptyFeatureVector,
  featuresToArray,
  isFeatureName,
} from './names.js';

describe('feature names', () => {
  it('is the closed set from ARCHITECTURE §3.6', () => {
    expect([...FEATURE_NAMES]).toEqual([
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
    ]);
    // hour_utc wraps 23.99 → 0 once a day: fed linearly into a model fitted on a window of minutes
    // it is hundreds of sigma out at midnight, so it is a rule feature only.
    expect(REGRESSION_EXCLUDED).toEqual(['lr_pred_bps', 'hour_utc']);
    expect(REGRESSION_FEATURES).toHaveLength(FEATURE_NAMES.length - 2);
    expect(REGRESSION_FEATURES).not.toContain('lr_pred_bps');
    expect(REGRESSION_FEATURES).not.toContain('hour_utc');
    // rules (and the digest that tells the miner what it may reference) keep hour_utc
    expect(RULE_FEATURES).toHaveLength(FEATURE_NAMES.length - 1);
    expect(RULE_FEATURES).toContain('hour_utc');
    expect(RULE_FEATURES).not.toContain('lr_pred_bps');
    expect(isFeatureName('hour_utc')).toBe(true);
    expect(isFeatureName('vol_20')).toBe(true);
    expect(isFeatureName('rsi_14')).toBe(false);
    expect(isFeatureName(42)).toBe(false);
  });

  it('builds vectors and arrays in feature order', () => {
    const v = emptyFeatureVector();
    expect(Object.keys(v)).toEqual([...FEATURE_NAMES]);
    expect(Object.values(v).every((x) => x === 0)).toBe(true);
    v.net_bps = 3;
    v.lr_pred_bps = 9;
    expect(featuresToArray(v)[1]).toBe(3);
    expect(featuresToArray(v, ['lr_pred_bps', 'net_bps'])).toEqual([9, 3]);
    expect(featuresToArray(v, REGRESSION_FEATURES)).toHaveLength(10);
  });

  it('describes every feature for the LLM digest', () => {
    const d = describeFeatures();
    for (const name of FEATURE_NAMES) expect(d[name].length).toBeGreaterThan(10);
    const lines = describeFeatureLines();
    expect(lines).toHaveLength(FEATURE_NAMES.length);
    expect(lines[0]).toMatch(/^spread_bps: /);
  });
});
