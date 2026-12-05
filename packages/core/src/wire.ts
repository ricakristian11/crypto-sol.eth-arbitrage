/**
 * Wire types shared by the API and the dashboard (ARCHITECTURE §6). bigint fields travel as decimal
 * strings. This module may import zod and plain types only: never the simulator or the paper engine.
 */
import { z } from 'zod';
import { FEATURE_NAMES } from './features/names.js';
import { PatternRuleSchema } from './rules/schema.js';
import type { Opportunity, PairStats, PaperState, PaperTrade, VenueBalance } from './types.js';
import { ETHEREUM_VENUE_IDS, SOLANA_VENUE_IDS } from './venues.js';

/** Longest decimal integer a wire bigint may carry: 2^256 has 78 digits, plus a sign and slack. */
export const MAX_BIGINT_STRING_CHARS = 80;
export const bigintString = z
  .string()
  .max(MAX_BIGINT_STRING_CHARS, 'integer string too long')
  .regex(/^-?\d+$/, 'expected a decimal integer string');
const finite = z.number().refine((v) => Number.isFinite(v), { message: 'must be a finite number' });
const positive = finite.refine((v) => v > 0, { message: 'must be > 0' });

export const ChainSchema = z.enum(['solana', 'ethereum']);
export const PairSchema = z.enum(['SOL/USDC', 'ETH/USDC']);
export const QuoteSourceSchema = z.enum(['live', 'simulated', 'replay']);
export const ExecutionClassSchema = z.enum(['atomic', 'inventory']);
export const TradeStatusSchema = z.enum(['filled', 'reverted', 'failed']);
export const GateModeSchema = z.enum(['lr', 'lr-or-rules', 'lr-and-rules']);
export const FeedHealthSchema = z.enum(['live', 'stale', 'down']);
export const FeedKindSchema = z.enum(['cex', 'dex', 'sim', 'replay']);
export const AppEnvSchema = z.enum(['dev', 'beta', 'prod']);
export const DataSourceSchema = z.enum(['live', 'simulated', 'mixed', 'down']);
export const PatternStatusSchema = z.enum(['candidate', 'active', 'rejected']);
export const FeatureNameSchema = z.enum(FEATURE_NAMES);
export const VenueIdSchema = z.enum([
  ...new Set<string>([...SOLANA_VENUE_IDS, ...ETHEREUM_VENUE_IDS]),
] as [string, ...string[]]);

/** `?chain=` on every chain-scoped route (defaults to the active chain when absent). */
export const ChainQueryWireSchema = z.object({ chain: ChainSchema.optional() });
export type ChainQueryWire = z.infer<typeof ChainQueryWireSchema>;
/** GET /api/paper/trades?limit=&chain= (query strings arrive as strings, hence coerce). */
export const TradesQueryWireSchema = ChainQueryWireSchema.extend({
  limit: z.coerce.number().int().positive().max(10_000).optional(),
});
export type TradesQueryWire = z.infer<typeof TradesQueryWireSchema>;

export const VenueQuoteWireSchema = z.object({
  venue: z.string().min(1),
  chain: ChainSchema,
  pair: PairSchema,
  buyPrice: positive,
  sellPrice: positive,
  mid: positive,
  bid: positive.optional(),
  ask: positive.optional(),
  fee: z.object({ lpOrTakerBps: finite, networkFeeUsd: finite, impactBps: finite }),
  source: QuoteSourceSchema,
  ts: finite,
  latencyMs: finite.optional(),
});
export type VenueQuoteWire = z.infer<typeof VenueQuoteWireSchema>;
/** GET /api/prices response. */
export const PricesWireSchema = z.array(VenueQuoteWireSchema);
export type PricesWire = z.infer<typeof PricesWireSchema>;

export const OpportunityFeesWireSchema = z.object({
  buyLpOrTakerUsd: finite,
  sellLpOrTakerUsd: finite,
  buyNetworkFeeUsd: finite,
  sellNetworkFeeUsd: finite,
  impactUsd: finite,
  rebalanceUsd: finite,
  totalUsd: finite,
});

export const OpportunityWireSchema = z.object({
  buyVenue: z.string().min(1),
  sellVenue: z.string().min(1),
  chain: ChainSchema,
  pair: PairSchema,
  notionalUsd: finite,
  baseAmount: bigintString,
  grossBps: finite,
  midSpreadBps: finite,
  netUsd: finite,
  netBps: finite,
  breakevenBps: finite,
  fees: OpportunityFeesWireSchema,
  executionClass: ExecutionClassSchema,
  ts: finite,
  quoteAgeMs: finite,
});
export type OpportunityWire = z.infer<typeof OpportunityWireSchema>;

export const GateDecisionWireSchema = z.object({
  pass: z.boolean(),
  mode: GateModeSchema,
  lrPredBps: finite.nullable(),
  matchedRuleIds: z.array(z.string()),
  reasons: z.array(z.string()),
});
export type GateDecisionWire = z.infer<typeof GateDecisionWireSchema>;

/** What GET /api/opportunities returns: ranked opportunities with their gate decision. */
export const OpportunityViewWireSchema = OpportunityWireSchema.extend({
  gate: GateDecisionWireSchema.nullable(),
});
export type OpportunityViewWire = z.infer<typeof OpportunityViewWireSchema>;

export const PaperTradeWireSchema = z.object({
  id: z.string().min(1),
  chain: ChainSchema,
  buyVenue: z.string().min(1),
  sellVenue: z.string().min(1),
  pairKey: z.string().min(1),
  executionClass: ExecutionClassSchema,
  notionalUsd: finite,
  baseAmount: bigintString,
  expectedNetUsd: finite,
  realizedNetUsd: finite,
  status: TradeStatusSchema,
  latencyMs: finite,
  gate: z.object({ lrPredBps: finite.nullable(), patternIds: z.array(z.string()) }),
  ts: finite,
  settledTs: finite,
});
export type PaperTradeWire = z.infer<typeof PaperTradeWireSchema>;
/** GET /api/paper/trades response. */
export const PaperTradesWireSchema = z.array(PaperTradeWireSchema);
export type PaperTradesWire = z.infer<typeof PaperTradesWireSchema>;

export const VenueBalanceWireSchema = z.object({ base: bigintString, quote: bigintString });

export const PairStatsWireSchema = z.object({
  n: finite,
  hitRate: finite,
  totalNetUsd: finite,
  avgNetBps: finite,
});

export const PaperMetricsWireSchema = z.object({
  trades: finite,
  wins: finite,
  losses: finite,
  winRate: finite,
  avgNetBps: finite,
  totalNetUsd: finite,
  maxDrawdownUsd: finite,
  byPair: z.record(z.string(), PairStatsWireSchema),
});

export const PaperSettingsWireSchema = z.object({
  notionalUsd: z.number().positive().max(1_000_000),
  minNetBps: z.number().min(-1_000).max(1_000),
  autoTrade: z.boolean(),
});
export type PaperSettingsWire = z.infer<typeof PaperSettingsWireSchema>;
/** PUT /api/paper/settings body. */
export const PaperSettingsPatchWireSchema = PaperSettingsWireSchema.partial();
export type PaperSettingsPatchWire = z.infer<typeof PaperSettingsPatchWireSchema>;

export const PaperStateWireSchema = z.object({
  chain: ChainSchema,
  ts: finite,
  balances: z.record(z.string(), VenueBalanceWireSchema),
  markMidUsd: finite.nullable(),
  equityUsd: finite,
  startingEquityUsd: finite,
  pnlUsd: finite,
  realizedPnlUsd: finite,
  inventoryPnlUsd: finite,
  metrics: PaperMetricsWireSchema,
  equityCurve: z.array(z.object({ ts: finite, equityUsd: finite, realizedPnlUsd: finite })),
  lastTrades: z.array(PaperTradeWireSchema),
  settings: PaperSettingsWireSchema,
  inFlight: finite,
});
export type PaperStateWire = z.infer<typeof PaperStateWireSchema>;

export const BacktestResultWireSchema = z.object({
  n: finite,
  hitRate: finite,
  totalNetUsd: finite,
  avgNetBps: finite,
  maxDrawdownUsd: finite,
  sharpeLike: finite,
  byPair: z.record(z.string(), PairStatsWireSchema),
});
export type BacktestResultWire = z.infer<typeof BacktestResultWireSchema>;

export const PatternWireSchema = z.object({
  rule: PatternRuleSchema,
  score: BacktestResultWireSchema.nullable(),
  status: PatternStatusSchema,
  source: z.object({
    provider: z.string().min(1),
    model: z.string().min(1),
    minedAt: finite,
  }),
  reason: z.string().optional(),
});
export type PatternWire = z.infer<typeof PatternWireSchema>;

// ---- market digest: the only thing the LLM miner sees (docs/LLM_PATTERNS.md, docs/SECURITY.md §3.6) ----

const stats = z.object({ mean: finite, std: finite, max: finite });

export const PairDigestSchema = z.object({
  buyVenue: VenueIdSchema,
  sellVenue: VenueIdSchema,
  executionClass: ExecutionClassSchema,
  /** Samples (history snapshots with both quotes) behind the statistics. */
  samples: finite,
  /** Raw mid-to-mid dislocation in bps. */
  midSpreadBps: stats,
  /** Net of all fees, impact and rebalance cost, in bps of notional. */
  netBps: stats,
  /** Mean fee hurdle: the mid spread at which net = 0. */
  breakevenBps: finite,
  /** Samples with net > 0 and with net > minNetBps. */
  positiveNet: finite,
  aboveMinNet: finite,
});
export type PairDigestWire = z.infer<typeof PairDigestSchema>;

export const TradeDigestSchema = z.object({
  buyVenue: VenueIdSchema,
  sellVenue: VenueIdSchema,
  executionClass: ExecutionClassSchema,
  status: TradeStatusSchema,
  expectedNetBps: finite,
  realizedNetBps: finite,
  latencyMs: finite,
  hourUtc: finite,
});
export type TradeDigestWire = z.infer<typeof TradeDigestSchema>;

/**
 * Closed, numbers-and-enums-only summary of a chain's recent market and paper history. Every string is
 * a member of a registry enum (Chain, VenueId, ExecutionClass, TradeStatus, FeatureName); no free text
 * from any feed or model output can appear, which `digest.test.ts` asserts on the serialised JSON.
 */
export const MarketDigestSchema = z.object({
  chain: ChainSchema,
  /** History window: number of snapshots and its time span. */
  windowSamples: finite,
  fromTs: finite,
  toTs: finite,
  notionalUsd: finite,
  minNetBps: finite,
  rebalanceCostBps: finite,
  pairs: z.array(PairDigestSchema),
  /** Positive-net observations (all pairs) per UTC hour, index 0..23. */
  hourUtcProfile: z.array(finite).length(24),
  trades: z.object({
    total: finite,
    filled: finite,
    reverted: finite,
    failed: finite,
    wins: finite,
    realizedNetUsd: finite,
    recent: z.array(TradeDigestSchema),
  }),
  signal: z
    .object({
      coefficients: z.record(FeatureNameSchema, finite),
      intercept: finite,
      metrics: z.object({ n: finite, oosHitRate: finite, mae: finite, r2: finite }),
    })
    .nullable(),
  features: z.array(FeatureNameSchema),
});
export type MarketDigestWire = z.infer<typeof MarketDigestSchema>;

export const SignalsWireSchema = z.object({
  chain: ChainSchema,
  coefficients: z.record(FeatureNameSchema, finite).nullable(),
  intercept: finite.nullable(),
  metrics: z.object({ n: finite, oosHitRate: finite, mae: finite, r2: finite }),
  lastPredBps: finite.nullable(),
  samples: finite,
  lambda: finite,
  refitEvery: finite,
  window: finite,
});
export type SignalsWire = z.infer<typeof SignalsWireSchema>;

export const FeedStatusWireSchema = z.object({
  id: z.string().min(1),
  chain: ChainSchema,
  kind: FeedKindSchema,
  health: FeedHealthSchema,
  source: QuoteSourceSchema,
  lastTs: finite.nullable(),
  message: z.string().optional(),
});
export type FeedStatusWire = z.infer<typeof FeedStatusWireSchema>;

export const LlmStatusWireSchema = z.object({
  enabled: z.boolean(),
  provider: z.string(),
  selectedModel: z.string().nullable(),
  allowedModels: z.array(z.string()),
});

export const HealthWireSchema = z.object({
  ok: z.boolean(),
  env: AppEnvSchema,
  ts: finite,
  uptimeSec: finite,
  version: z.string(),
  chains: z.record(
    ChainSchema,
    z.object({ source: DataSourceSchema, feeds: z.array(FeedStatusWireSchema) }),
  ),
  llm: LlmStatusWireSchema,
});
export type HealthWire = z.infer<typeof HealthWireSchema>;

export const PublicConfigWireSchema = z.object({
  env: AppEnvSchema,
  chains: z.array(ChainSchema),
  activeChain: ChainSchema,
  notionalUsd: finite,
  minNetBps: finite,
  lrThresholdBps: finite,
  gateMode: GateModeSchema,
  llm: LlmStatusWireSchema,
});
export type PublicConfigWire = z.infer<typeof PublicConfigWireSchema>;

export const ChainWireSchema = z.object({ chain: ChainSchema });
export type ChainWire = z.infer<typeof ChainWireSchema>;

export const MineRequestWireSchema = z.object({ model: z.string().min(1).optional() });
export type MineRequestWire = z.infer<typeof MineRequestWireSchema>;
export const PatternUpdateWireSchema = z.object({ active: z.boolean() });
export type PatternUpdateWire = z.infer<typeof PatternUpdateWireSchema>;
export const SelectModelWireSchema = z.object({ model: z.string().min(1) });
export type SelectModelWire = z.infer<typeof SelectModelWireSchema>;
export const ModelsWireSchema = z.object({
  selected: z.string().nullable(),
  allowed: z.array(z.object({ id: z.string(), label: z.string(), default: z.boolean() })),
});
export type ModelsWire = z.infer<typeof ModelsWireSchema>;

/**
 * POST /api/patterns/mine response (ARCHITECTURE §6). `patterns` are the run's proposals as the
 * registry holds them (scored, candidate until the backtest bar is met); `refused` carries a
 * safety-classifier decline; `usage`/`costUsd` come from the cost meter; `trialsEvaluated` counts
 * every proposal ever scored on the chain.
 */
export const MineResponseWireSchema = z.object({
  runId: z.string().min(1),
  chain: ChainSchema,
  provider: z.string().min(1),
  model: z.string().min(1),
  requestedModel: z.string().min(1),
  effort: z.enum(['low', 'medium', 'high']),
  ts: finite,
  patterns: z.array(PatternWireSchema),
  rejected: z.array(z.object({ index: finite, reason: z.string() })),
  dropped: finite,
  refused: z
    .object({ category: z.string().nullable(), explanation: z.string().nullable() })
    .nullable(),
  /** Human-readable refusal text (null when the model answered). */
  refusal: z.string().nullable(),
  usage: z.object({
    inputTokens: finite,
    outputTokens: finite,
    cacheReadInputTokens: finite,
    cacheCreationInputTokens: finite,
    costUsd: finite,
  }),
  costUsd: finite,
  spentTodayUsd: finite,
  remainingTodayUsd: finite,
  trialsEvaluated: finite,
  notes: z.string().max(500),
  servedByFallback: z.boolean(),
});
export type MineResponseWire = z.infer<typeof MineResponseWireSchema>;

const envelope = <T extends string, P extends z.ZodType>(type: T, payload: P) =>
  z.object({ type: z.literal(type), chain: ChainSchema, ts: finite, payload });

export const SnapshotPayloadWireSchema = z.object({
  quotes: z.array(VenueQuoteWireSchema),
  opportunities: z.array(OpportunityViewWireSchema),
  paperState: PaperStateWireSchema,
  feeds: z.array(FeedStatusWireSchema),
  patterns: z.array(PatternWireSchema),
  signals: SignalsWireSchema,
});

export const WsEnvelopeSchema = z.discriminatedUnion('type', [
  envelope('snapshot', SnapshotPayloadWireSchema),
  envelope('quotes', z.array(VenueQuoteWireSchema)),
  envelope('opportunities', z.array(OpportunityViewWireSchema)),
  envelope('trade', PaperTradeWireSchema),
  envelope('paper_state', PaperStateWireSchema),
  envelope('feed_status', z.array(FeedStatusWireSchema)),
  envelope('patterns', z.array(PatternWireSchema)),
  envelope('chain_changed', ChainWireSchema),
  envelope('signals', SignalsWireSchema),
]);
export type WsEnvelope = z.infer<typeof WsEnvelopeSchema>;
export type WsEnvelopeType = WsEnvelope['type'];

export const ClientHelloSchema = z.object({
  type: z.literal('hello'),
  chain: ChainSchema.optional(),
});
export type ClientHello = z.infer<typeof ClientHelloSchema>;
export const ClientMessageSchema = ClientHelloSchema;
export type ClientMessage = z.infer<typeof ClientMessageSchema>;

export function parseWsEnvelope(input: unknown): WsEnvelope {
  return WsEnvelopeSchema.parse(input);
}

export function parseClientMessage(input: unknown): ClientMessage {
  return ClientMessageSchema.parse(input);
}

// ---- converters for bigint-bearing types ----

export function opportunityToWire(opp: Opportunity): OpportunityWire {
  return { ...opp, fees: { ...opp.fees }, baseAmount: opp.baseAmount.toString() };
}

export function opportunityFromWire(wire: OpportunityWire): Opportunity {
  return { ...wire, fees: { ...wire.fees }, baseAmount: BigInt(wire.baseAmount) };
}

export function paperTradeToWire(trade: PaperTrade): PaperTradeWire {
  return {
    ...trade,
    baseAmount: trade.baseAmount.toString(),
    gate: { lrPredBps: trade.gate.lrPredBps, patternIds: [...trade.gate.patternIds] },
  };
}

export function paperTradeFromWire(wire: PaperTradeWire): PaperTrade {
  return {
    ...wire,
    baseAmount: BigInt(wire.baseAmount),
    gate: { lrPredBps: wire.gate.lrPredBps, patternIds: [...wire.gate.patternIds] },
  };
}

function metricsCopy<T extends { byPair: Record<string, PairStats> }>(m: T): T {
  const byPair: Record<string, PairStats> = {};
  for (const [k, v] of Object.entries(m.byPair)) byPair[k] = { ...v };
  return { ...m, byPair };
}

function balancesToWire(
  balances: Record<string, VenueBalance>,
): Record<string, { base: string; quote: string }> {
  const out: Record<string, { base: string; quote: string }> = {};
  for (const [venue, b] of Object.entries(balances))
    out[venue] = { base: b.base.toString(), quote: b.quote.toString() };
  return out;
}

function balancesFromWire(
  balances: Record<string, { base: string; quote: string }>,
): Record<string, VenueBalance> {
  const out: Record<string, VenueBalance> = {};
  for (const [venue, b] of Object.entries(balances))
    out[venue] = { base: BigInt(b.base), quote: BigInt(b.quote) };
  return out;
}

export function paperStateToWire(state: PaperState): PaperStateWire {
  return {
    ...state,
    balances: balancesToWire(state.balances),
    metrics: metricsCopy(state.metrics),
    equityCurve: state.equityCurve.map((p) => ({ ...p })),
    lastTrades: state.lastTrades.map(paperTradeToWire),
    settings: { ...state.settings },
  };
}

export function paperStateFromWire(wire: PaperStateWire): PaperState {
  return {
    ...wire,
    balances: balancesFromWire(wire.balances),
    metrics: metricsCopy(wire.metrics),
    equityCurve: wire.equityCurve.map((p) => ({ ...p })),
    lastTrades: wire.lastTrades.map(paperTradeFromWire),
    settings: { ...wire.settings },
  };
}

export function toWire(value: Opportunity): OpportunityWire;
export function toWire(value: PaperTrade): PaperTradeWire;
export function toWire(value: PaperState): PaperStateWire;
export function toWire(
  value: Opportunity | PaperTrade | PaperState,
): OpportunityWire | PaperTradeWire | PaperStateWire {
  if ('balances' in value) return paperStateToWire(value);
  if ('status' in value) return paperTradeToWire(value);
  return opportunityToWire(value);
}

export function fromWire(value: OpportunityWire): Opportunity;
export function fromWire(value: PaperTradeWire): PaperTrade;
export function fromWire(value: PaperStateWire): PaperState;
export function fromWire(
  value: OpportunityWire | PaperTradeWire | PaperStateWire,
): Opportunity | PaperTrade | PaperState {
  if ('balances' in value) return paperStateFromWire(value);
  if ('status' in value) return paperTradeFromWire(value);
  return opportunityFromWire(value);
}
