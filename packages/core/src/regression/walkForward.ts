import { SingularMatrixError } from '../errors.js';
import {
  FEATURE_NAMES,
  REGRESSION_FEATURES,
  featuresToArray,
  type FeatureName,
  type FeatureVector,
} from '../features/names.js';
import { fitRidge, predict, type RidgeModel } from './ridge.js';

export interface RidgeSignalOptions {
  featureNames?: readonly FeatureName[];
  lambda?: number;
  /** Refit after this many new samples. */
  refitEvery?: number;
  /** Trailing window of samples used by each fit. */
  window?: number;
  /** No model is produced before this many samples. */
  minSamples?: number;
  /** Out-of-sample records kept for metrics (bounded memory; metrics recover after bad stretches). */
  oosWindow?: number;
  /**
   * Each standardised input is clamped to ± this many sigma of the fitted window before it is weighted
   * (`Infinity` disables it). Inside the range predictions are unchanged.
   */
  inputClampSigma?: number;
}

export interface SignalMetrics {
  n: number;
  /** Fraction of out-of-sample predictions with the same sign as the target. */
  oosHitRate: number;
  mae: number;
  r2: number;
}

interface Sample {
  x: number[];
  y: number;
}

interface OosRecord {
  pred: number;
  target: number;
}

export const DEFAULT_SIGNAL_OPTIONS: Required<RidgeSignalOptions> = {
  featureNames: REGRESSION_FEATURES,
  lambda: 1,
  refitEvery: 10,
  window: 500,
  minSamples: 20,
  oosWindow: 5_000,
  inputClampSigma: 6,
};

/**
 * Walk-forward ridge regression. A sample's prediction is always made by a model fitted on strictly
 * earlier samples: `addSample` first scores the sample out-of-sample, then stores it, then maybe refits.
 */
export class RidgeSignal {
  readonly options: Required<RidgeSignalOptions>;
  private samples: Sample[] = [];
  private model: RidgeModel | null = null;
  private sinceFit = 0;
  private oos: OosRecord[] = [];
  private fitCount = 0;
  private fitFailureCount = 0;

  constructor(options: RidgeSignalOptions = {}) {
    this.options = { ...DEFAULT_SIGNAL_OPTIONS, ...options };
    const { refitEvery, window, minSamples, lambda, oosWindow, inputClampSigma } = this.options;
    if (
      refitEvery < 1 ||
      window < 1 ||
      minSamples < 1 ||
      lambda < 0 ||
      oosWindow < 1 ||
      !(inputClampSigma > 0)
    ) {
      throw new RangeError('invalid RidgeSignal options');
    }
  }

  get size(): number {
    return this.samples.length;
  }

  /** Number of fits performed so far. */
  get fits(): number {
    return this.fitCount;
  }

  /** Refits skipped because the trailing window was singular (λ = 0 with collinear or too few rows). */
  get fitFailures(): number {
    return this.fitFailureCount;
  }

  /** Number of samples the current model was fitted on (0 when there is no model). */
  get fittedOn(): number {
    return this.model?.n ?? 0;
  }

  hasModel(): boolean {
    return this.model !== null;
  }

  /**
   * Prediction for `features`, or null without a model or when the result is not finite. Inputs are
   * clamped to ±`inputClampSigma` of the fitted window, so no single column can run away with it.
   */
  predict(features: FeatureVector): number | null {
    if (this.model === null) return null;
    const x = featuresToArray(features, this.options.featureNames);
    if (!x.every(Number.isFinite)) return null;
    const pred = predict(this.model, x, this.options.inputClampSigma);
    return Number.isFinite(pred) ? pred : null;
  }

  /**
   * Scores the sample out-of-sample, stores it, and maybe refits. Non-finite targets or features are
   * rejected (a single NaN would otherwise poison every coefficient).
   */
  addSample(features: FeatureVector, target: number): void {
    if (!Number.isFinite(target)) throw new RangeError('target must be finite');
    const x = featuresToArray(features, this.options.featureNames);
    if (!x.every(Number.isFinite)) throw new RangeError('features must be finite');
    const pred = this.predict(features);
    if (pred !== null) {
      this.oos.push({ pred, target });
      if (this.oos.length > this.options.oosWindow) {
        this.oos = this.oos.slice(this.oos.length - this.options.oosWindow);
      }
    }
    this.samples.push({ x, y: target });
    if (this.samples.length > this.options.window) {
      this.samples = this.samples.slice(this.samples.length - this.options.window);
    }
    this.sinceFit += 1;
    const due =
      this.model === null
        ? this.samples.length >= this.options.minSamples
        : this.sinceFit >= this.options.refitEvery;
    if (due && this.samples.length >= this.options.minSamples) this.refit();
  }

  /** Refits on the trailing window; a singular window keeps the previous model (counted in `fitFailures`). */
  refit(): void {
    const x = this.samples.map((s) => s.x);
    const y = this.samples.map((s) => s.y);
    try {
      this.model = fitRidge(x, y, this.options.lambda);
      this.fitCount += 1;
    } catch (err) {
      if (!(err instanceof SingularMatrixError)) throw err;
      this.fitFailureCount += 1;
    }
    this.sinceFit = 0;
  }

  metrics(): SignalMetrics {
    const n = this.oos.length;
    if (n === 0) return { n: 0, oosHitRate: 0, mae: 0, r2: 0 };
    let hits = 0;
    let absErr = 0;
    let sumT = 0;
    for (const r of this.oos) {
      if (r.pred > 0 === r.target > 0) hits += 1;
      absErr += Math.abs(r.pred - r.target);
      sumT += r.target;
    }
    const meanT = sumT / n;
    let sse = 0;
    let sst = 0;
    for (const r of this.oos) {
      sse += (r.target - r.pred) ** 2;
      sst += (r.target - meanT) ** 2;
    }
    return { n, oosHitRate: hits / n, mae: absErr / n, r2: sst === 0 ? 0 : 1 - sse / sst };
  }

  /** Standardised coefficients by feature name (0 for features the model does not use), or null before the first fit. */
  coefficients(): Record<FeatureName, number> | null {
    if (this.model === null) return null;
    const out: Partial<Record<FeatureName, number>> = {};
    for (const name of FEATURE_NAMES) out[name] = 0;
    this.options.featureNames.forEach((name, j) => {
      out[name] = this.model?.coefficients[j] ?? 0;
    });
    return out as Record<FeatureName, number>;
  }

  intercept(): number | null {
    return this.model?.intercept ?? null;
  }

  reset(): void {
    this.samples = [];
    this.model = null;
    this.sinceFit = 0;
    this.oos = [];
    this.fitCount = 0;
    this.fitFailureCount = 0;
  }
}
