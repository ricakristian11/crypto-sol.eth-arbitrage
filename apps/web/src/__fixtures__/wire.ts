/**
 * Hand-written wire payloads, parsed through the `@arb/core/wire` zod schemas so a fixture that
 * drifts from the contract fails loudly in the test that uses it.
 */
import type { Chain } from '@arb/core';
import type {
  FeedStatusWire,
  HealthWire,
  MineResponseWire,
  ModelsWire,
  OpportunityViewWire,
  PaperStateWire,
  PaperTradeWire,
  PatternWire,
  PublicConfigWire,
  SignalsWire,
  VenueQuoteWire,
} from '@arb/core/wire';
import {
  FeedStatusWireSchema,
  HealthWireSchema,
  MineResponseWireSchema,
  ModelsWireSchema,
  OpportunityViewWireSchema,
  PaperStateWireSchema,
  PaperTradeWireSchema,
  PatternWireSchema,
  PublicConfigWireSchema,
  SignalsWireSchema,
  VenueQuoteWireSchema,
} from '@arb/core/wire';

export const T0 = 1_761_912_000_000; // 2025-10-31T12:00:00Z

export function quote(
  venue: string,
  mid: number,
  overrides: Partial<VenueQuoteWire> = {},
  chain: Chain = 'solana',
): VenueQuoteWire {
  return VenueQuoteWireSchema.parse({
    venue,
    chain,
    pair: chain === 'solana' ? 'SOL/USDC' : 'ETH/USDC',
    buyPrice: mid * 1.0015,
    sellPrice: mid * 0.9985,
    mid,
    fee: { lpOrTakerBps: 25, networkFeeUsd: 0.02, impactBps: 3.5 },
    source: 'simulated',
    ts: T0,
    ...overrides,
  });
}

export const SOLANA_QUOTES: VenueQuoteWire[] = [
  quote('raydium', 185.2),
  quote('orca', 185.5, { fee: { lpOrTakerBps: 30, networkFeeUsd: 0.03, impactBps: 4.1 } }),
  quote('binance', 185.3, {
    fee: { lpOrTakerBps: 10, networkFeeUsd: 0, impactBps: 1 },
    source: 'live',
    bid: 185.29,
    ask: 185.31,
  }),
];

export const ETHEREUM_QUOTES: VenueQuoteWire[] = [
  quote(
    'uniswap-v3-500',
    3_412.1,
    { fee: { lpOrTakerBps: 5, networkFeeUsd: 2.4, impactBps: 2 } },
    'ethereum',
  ),
  quote(
    'kraken',
    3_413.4,
    { fee: { lpOrTakerBps: 80, networkFeeUsd: 0, impactBps: 1 } },
    'ethereum',
  ),
];

export const OPPORTUNITY: OpportunityViewWire = OpportunityViewWireSchema.parse({
  buyVenue: 'raydium',
  sellVenue: 'orca',
  chain: 'solana',
  pair: 'SOL/USDC',
  notionalUsd: 1000,
  baseAmount: '5399568034',
  grossBps: 12.4,
  midSpreadBps: 16.2,
  netUsd: 0.83,
  netBps: 8.3,
  breakevenBps: 7.9,
  fees: {
    buyLpOrTakerUsd: 0.25,
    sellLpOrTakerUsd: 0.3,
    buyNetworkFeeUsd: 0.02,
    sellNetworkFeeUsd: 0.03,
    impactUsd: 0.11,
    rebalanceUsd: 0,
    totalUsd: 0.71,
  },
  executionClass: 'atomic',
  ts: T0,
  quoteAgeMs: 420,
  gate: {
    pass: true,
    mode: 'lr-or-rules',
    lrPredBps: 3.1,
    matchedRuleIds: ['rule-abc'],
    reasons: ['lr_pred_bps 3.1 > 2'],
  },
});

export const BLOCKED_OPPORTUNITY: OpportunityViewWire = OpportunityViewWireSchema.parse({
  ...OPPORTUNITY,
  buyVenue: 'binance',
  sellVenue: 'orca',
  executionClass: 'inventory',
  netUsd: -1.2,
  netBps: -12,
  fees: { ...OPPORTUNITY.fees, buyLpOrTakerUsd: 1.0, rebalanceUsd: 0.2, totalUsd: 1.66 },
  gate: {
    pass: false,
    mode: 'lr-or-rules',
    lrPredBps: -0.4,
    matchedRuleIds: [],
    reasons: ['net below minNetBps'],
  },
});

export const TRADE: PaperTradeWire = PaperTradeWireSchema.parse({
  id: 'solana-000001',
  chain: 'solana',
  buyVenue: 'raydium',
  sellVenue: 'orca',
  pairKey: 'raydium->orca',
  executionClass: 'atomic',
  notionalUsd: 1000,
  baseAmount: '5399568034',
  expectedNetUsd: 0.83,
  realizedNetUsd: 0.61,
  status: 'filled',
  latencyMs: 612,
  gate: { lrPredBps: 3.1, patternIds: [] },
  ts: T0 + 1000,
  settledTs: T0 + 1612,
});

export const REVERTED_TRADE: PaperTradeWire = PaperTradeWireSchema.parse({
  ...TRADE,
  id: 'solana-000002',
  realizedNetUsd: -0.05,
  status: 'reverted',
  ts: T0 + 2000,
  settledTs: T0 + 2600,
});

export const FAILED_TRADE: PaperTradeWire = PaperTradeWireSchema.parse({
  ...TRADE,
  id: 'solana-000003',
  realizedNetUsd: -0.05,
  status: 'failed',
  ts: T0 + 3000,
  settledTs: T0 + 3600,
});

export const PAPER_STATE: PaperStateWire = PaperStateWireSchema.parse({
  chain: 'solana',
  ts: T0 + 4000,
  balances: {
    raydium: { base: '27000000000', quote: '5000000000' },
    orca: { base: '27000000000', quote: '5000610000' },
  },
  markMidUsd: 185.3,
  equityUsd: 20_006.2,
  startingEquityUsd: 20_000,
  pnlUsd: 6.2,
  realizedPnlUsd: 0.51,
  inventoryPnlUsd: 5.69,
  metrics: {
    trades: 3,
    wins: 1,
    losses: 2,
    winRate: 1 / 3,
    avgNetBps: 1.7,
    totalNetUsd: 0.51,
    maxDrawdownUsd: 0.1,
    byPair: { 'raydium->orca': { n: 3, hitRate: 1 / 3, totalNetUsd: 0.51, avgNetBps: 1.7 } },
  },
  equityCurve: [
    { ts: T0, equityUsd: 20_000, realizedPnlUsd: 0 },
    { ts: T0 + 2000, equityUsd: 20_001, realizedPnlUsd: 0.61 },
    { ts: T0 + 4000, equityUsd: 20_006.2, realizedPnlUsd: 0.51 },
  ],
  lastTrades: [TRADE, REVERTED_TRADE, FAILED_TRADE],
  settings: { notionalUsd: 1000, minNetBps: 5, autoTrade: true },
  inFlight: 0,
});

export const SIGNALS: SignalsWire = SignalsWireSchema.parse({
  chain: 'solana',
  // zod 4 `z.record(z.enum(...))` is exhaustive: every feature name must be present.
  coefficients: {
    spread_bps: 0.42,
    net_bps: 0.9,
    spread_z_20: -0.12,
    spread_mean_5: 0.05,
    mid_ret_1: -0.02,
    mid_ret_5: 0.03,
    vol_20: -0.08,
    gas_bps: -0.3,
    hour_utc: 0.01,
    secs_since_last_opp: 0.0,
    quote_age_ms: -0.15,
    lr_pred_bps: 0,
  },
  intercept: 0.2,
  metrics: { n: 120, oosHitRate: 0.58, mae: 2.4, r2: 0.11 },
  lastPredBps: 3.1,
  samples: 160,
  lambda: 1,
  refitEvery: 20,
  window: 500,
});

export const PATTERN: PatternWire = PatternWireSchema.parse({
  rule: {
    id: 'rule-abc',
    name: 'Wide spread off-hours',
    hypothesis: 'Dislocations widen when US desks are offline and gas is cheap.',
    chain: 'solana',
    buyVenue: 'raydium',
    sellVenue: 'orca',
    when: {
      all: [
        { feature: 'spread_bps', op: '>', value: 12 },
        {
          any: [
            { feature: 'hour_utc', op: '<', value: 6 },
            { feature: 'hour_utc', op: '>=', value: 20 },
          ],
        },
        { not: { feature: 'quote_age_ms', op: '>', value: 1500 } },
      ],
    },
    minNetBps: 5,
    maxNotionalUsd: 1000,
    expectedEdgeBps: 8,
    confidence: 0.7,
  },
  score: {
    n: 42,
    hitRate: 0.62,
    totalNetUsd: 18.4,
    avgNetBps: 4.4,
    maxDrawdownUsd: 3.1,
    sharpeLike: 1.2,
    byPair: { 'raydium->orca': { n: 42, hitRate: 0.62, totalNetUsd: 18.4, avgNetBps: 4.4 } },
  },
  status: 'active',
  source: { provider: 'mock', model: 'claude-opus-5-5', minedAt: T0 },
});

export const CANDIDATE_PATTERN: PatternWire = PatternWireSchema.parse({
  ...PATTERN,
  rule: {
    ...PATTERN.rule,
    id: 'rule-def',
    name: 'Momentum follow',
    when: { feature: 'mid_ret_5', op: '>', value: 3 },
  },
  score: null,
  status: 'candidate',
  reason: 'needs 20 samples (has 4)',
});

export const FEEDS: FeedStatusWire[] = [
  FeedStatusWireSchema.parse({
    id: 'sim',
    chain: 'solana',
    kind: 'sim',
    health: 'live',
    source: 'simulated',
    lastTs: T0,
  }),
];

/** One per-venue feed status, as FeedManager reports them (`id` is the venue id). */
export function feed(
  id: string,
  kind: FeedStatusWire['kind'],
  health: FeedStatusWire['health'],
  overrides: Partial<FeedStatusWire> = {},
): FeedStatusWire {
  return FeedStatusWireSchema.parse({
    id,
    chain: 'solana',
    kind,
    health,
    source: 'live',
    lastTs: null,
    ...overrides,
  });
}

export const LIVE_FEEDS: FeedStatusWire[] = [
  FeedStatusWireSchema.parse({
    id: 'binance',
    chain: 'solana',
    kind: 'cex',
    health: 'live',
    source: 'live',
    lastTs: T0,
  }),
  FeedStatusWireSchema.parse({
    id: 'raydium',
    chain: 'solana',
    kind: 'dex',
    health: 'live',
    source: 'live',
    lastTs: T0,
  }),
];

export function config(overrides: Partial<PublicConfigWire> = {}): PublicConfigWire {
  return PublicConfigWireSchema.parse({
    env: 'dev',
    chains: ['solana', 'ethereum'],
    activeChain: 'solana',
    notionalUsd: 1000,
    minNetBps: 5,
    lrThresholdBps: 2,
    gateMode: 'lr-or-rules',
    llm: {
      enabled: true,
      provider: 'mock',
      selectedModel: 'claude-opus-5-5',
      allowedModels: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'],
    },
    ...overrides,
  });
}

export const PROD_CONFIG: PublicConfigWire = config({
  env: 'prod',
  gateMode: 'lr',
  llm: { enabled: false, provider: 'off', selectedModel: null, allowedModels: [] },
});

export const MODELS: ModelsWire = ModelsWireSchema.parse({
  selected: 'claude-opus-5-5',
  allowed: [
    { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', default: true },
    { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5', default: false },
    { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5', default: false },
  ],
});

export function health(overrides: Partial<HealthWire> = {}): HealthWire {
  return HealthWireSchema.parse({
    ok: true,
    env: 'dev',
    ts: T0,
    uptimeSec: 12,
    version: '0.1.0',
    chains: {
      solana: { source: 'simulated', feeds: FEEDS },
      ethereum: { source: 'simulated', feeds: [] },
    },
    llm: config().llm,
    ...overrides,
  });
}

/** POST /api/patterns/mine response, as the orchestrator builds it (ARCHITECTURE §6). */
export function mineResponse(overrides: Partial<MineResponseWire> = {}): MineResponseWire {
  return MineResponseWireSchema.parse({
    runId: 'run-0001',
    chain: 'solana',
    provider: 'mock',
    model: 'claude-opus-5-5',
    requestedModel: 'claude-opus-5-5',
    effort: 'medium',
    ts: T0,
    patterns: [CANDIDATE_PATTERN],
    rejected: [{ index: 1, reason: 'unknown feature' }],
    dropped: 0,
    refused: null,
    refusal: null,
    usage: {
      inputTokens: 1200,
      outputTokens: 300,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
      costUsd: 0.0123,
    },
    costUsd: 0.0123,
    spentTodayUsd: 0.0123,
    remainingTodayUsd: 4.9877,
    trialsEvaluated: 17,
    notes: '',
    servedByFallback: false,
    ...overrides,
  });
}
