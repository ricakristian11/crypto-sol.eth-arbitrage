import { DEFAULT_MAX_QUOTE_AGE_MS, findOpportunities } from '../arbitrage.js';
import { computeFeatures } from '../features/compute.js';
import type { FeatureName, FeatureVector } from '../features/names.js';
import { History, executionRepriceTs, realizeExecution } from '../history.js';
import { parsePaperConfig, type PaperConfigInput } from '../paper/config.js';
import { CONSIDER_RESULTS, PaperEngine, type ConsiderResult } from '../paper/engine.js';
import { referenceMid } from '../quotes.js';
import {
  RidgeSignal,
  type RidgeSignalOptions,
  type SignalMetrics,
} from '../regression/walkForward.js';
import { createRng } from '../rng.js';
import type { PatternRule } from '../rules/schema.js';
import { gate } from '../strategy.js';
import type {
  Chain,
  GateMode,
  Opportunity,
  OpportunitySnapshot,
  PaperState,
  PaperTrade,
} from '../types.js';
import { pairKey } from '../venues.js';
import { MarketSimulator } from './marketSim.js';
import type { ProfileOverrides } from './venueProfiles.js';

export interface SessionOptions {
  chain: Chain;
  seed: number;
  ticks: number;
  tickMs?: number;
  startTs?: number;
  notionalUsd?: number;
  minNetBps?: number;
  lrThresholdBps?: number;
  /** Opportunities above this net bps are recorded (with realised outcome) as training samples. */
  trainMinNetBps?: number;
  maxTrainPerTick?: number;
  mode?: GateMode;
  activeRules?: readonly PatternRule[];
  signal?: RidgeSignalOptions;
  paper?: PaperConfigInput;
  profile?: ProfileOverrides;
  historyLen?: number;
  /** Keep realised OpportunitySnapshots (memory grows with ticks). */
  keepSnapshots?: boolean;
}

export interface SessionResult {
  chain: Chain;
  seed: number;
  ticks: number;
  state: PaperState;
  trades: PaperTrade[];
  signal: SignalMetrics;
  coefficients: Record<FeatureName, number> | null;
  snapshots: OpportunitySnapshot[];
  ticksWithPositiveNet: number;
  opportunitiesConsidered: number;
  /** What the paper engine answered for each considered opportunity (sums to `opportunitiesConsidered`). */
  considerResults: Record<ConsiderResult, number>;
  lastTs: number;
}

interface TrainingCandidate {
  opp: Opportunity;
  features: FeatureVector;
  key: string;
}

export const DEFAULT_SESSION_START_TS = 1_700_000_000_000;
/** Regression gate threshold: swept over seeds 42/7/123/2024, 2 bps keeps the Solana win rate mid-band. */
export const DEFAULT_LR_THRESHOLD_BPS = 2;

/**
 * Pure end-to-end run: simulator → opportunities → history → features → walk-forward ridge
 * (trained online on realised outcomes) → gate → paper engine. Deterministic for a given seed.
 */
export function runSimulatedSession(opts: SessionOptions): SessionResult {
  const tickMs = opts.tickMs ?? 1_000;
  const notionalUsd = opts.notionalUsd ?? 1_000;
  const minNetBps = opts.minNetBps ?? 5;
  const lrThresholdBps = opts.lrThresholdBps ?? DEFAULT_LR_THRESHOLD_BPS;
  const trainMinNetBps = opts.trainMinNetBps ?? -10;
  const maxTrainPerTick = opts.maxTrainPerTick ?? 8;
  const mode = opts.mode ?? 'lr';
  const activeRules = opts.activeRules ?? [];
  const startTs = opts.startTs ?? DEFAULT_SESSION_START_TS;
  const paperConfig = parsePaperConfig({ ...(opts.paper ?? {}), notionalUsd, minNetBps });
  const latencyMs = paperConfig.chains[opts.chain].latencyMs;
  const rebalanceCostBps = paperConfig.rebalanceCostBps;

  const sim = new MarketSimulator(opts.chain, opts.seed, opts.profile, { notionalUsd });
  const history = new History(opts.chain, opts.historyLen ?? 4_096);
  const signal = new RidgeSignal(opts.signal);
  const engine = new PaperEngine(paperConfig, createRng(opts.seed + 1), opts.chain);
  const snapshots: OpportunitySnapshot[] = [];
  let training: TrainingCandidate[] = [];
  const lastOppTs = new Map<string, number>();
  let ticksWithPositiveNet = 0;
  let considered = 0;
  const considerResults = Object.fromEntries(CONSIDER_RESULTS.map((r) => [r, 0])) as Record<
    ConsiderResult,
    number
  >;
  let now = startTs;

  for (let i = 0; i < opts.ticks; i += 1) {
    now = startTs + i * tickMs;
    const tick = sim.tick(now);
    history.push({ chain: opts.chain, ts: now, quotes: tick.quotes, networkFee: tick.networkFee });
    const mid = referenceMid(tick.quotes);
    if (mid !== null) engine.observeMid(mid, now);

    engine.settle(now, history);

    const stillPending: TrainingCandidate[] = [];
    for (const c of training) {
      const outcome = realizeExecution(history, c.opp, latencyMs);
      if (outcome === null) {
        // Not observable yet: keep waiting. Observable but a leg has no fresh quote at the
        // re-pricing time (a stalled venue): there is no honest target, so the sample is skipped.
        const repriceTs = executionRepriceTs(history, c.opp, latencyMs);
        if (repriceTs === null || now < repriceTs) stillPending.push(c);
        continue;
      }
      signal.addSample(c.features, outcome.realizedNetBps);
      if (opts.keepSnapshots ?? true) {
        snapshots.push({
          chain: opts.chain,
          pairKey: c.key,
          buyVenue: c.opp.buyVenue,
          sellVenue: c.opp.sellVenue,
          ts: c.opp.ts,
          notionalUsd: c.opp.notionalUsd,
          netBps: c.opp.netBps,
          networkFeeBps:
            ((c.opp.fees.buyNetworkFeeUsd + c.opp.fees.sellNetworkFeeUsd) / c.opp.notionalUsd) *
            10_000,
          executionClass: c.opp.executionClass,
          features: c.features,
          realizedNetBps: outcome.realizedNetBps,
        });
      }
    }
    training = stillPending;

    const opps = findOpportunities(tick.quotes, {
      notionalUsd,
      rebalanceCostBps,
      maxQuoteAgeMs: DEFAULT_MAX_QUOTE_AGE_MS[opts.chain],
      now,
    });
    if (opps.some((o) => o.netBps > 0)) ticksWithPositiveNet += 1;

    let trained = 0;
    for (const opp of opps) {
      if (opp.netBps <= trainMinNetBps) break;
      const key = pairKey(opp.buyVenue, opp.sellVenue);
      const features = computeFeatures(history, key, now, {
        notionalUsd,
        rebalanceCostBps,
        lrPredBps: null,
        lastOppTs: lastOppTs.get(key) ?? null,
      });
      if (features === null) continue;
      const lrPredBps = signal.predict(features);
      features.lr_pred_bps = lrPredBps ?? 0;
      if (opp.netBps > 0) lastOppTs.set(key, now);
      if (trained < maxTrainPerTick) {
        training.push({ opp, features, key });
        trained += 1;
      }
      if (opp.netBps > minNetBps) {
        considered += 1;
        const decision = gate(opp, features, { mode, lrPredBps, lrThresholdBps, activeRules });
        considerResults[engine.consider(opp, decision, now)] += 1;
      }
    }
  }

  return {
    chain: opts.chain,
    seed: opts.seed,
    ticks: opts.ticks,
    state: engine.state(),
    trades: engine.trades(),
    signal: signal.metrics(),
    coefficients: signal.coefficients(),
    snapshots,
    ticksWithPositiveNet,
    opportunitiesConsidered: considered,
    considerResults,
    lastTs: now,
  };
}
