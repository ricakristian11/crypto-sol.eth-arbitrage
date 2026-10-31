import type { FeatureVector } from './features/names.js';

export const CHAINS = ['solana', 'ethereum'] as const;
export type Chain = (typeof CHAINS)[number];

export const PAIRS = ['SOL/USDC', 'ETH/USDC'] as const;
export type Pair = (typeof PAIRS)[number];

export const VENUE_KINDS = ['dex', 'cex'] as const;
export type VenueKind = (typeof VENUE_KINDS)[number];

export const EXECUTION_CLASSES = ['atomic', 'inventory'] as const;
/** DEX→DEX on one chain is atomic (revert loses only network fees); any CEX leg is inventory-based. */
export type ExecutionClass = (typeof EXECUTION_CLASSES)[number];

export const QUOTE_SOURCES = ['live', 'simulated', 'replay'] as const;
export type QuoteSource = (typeof QUOTE_SOURCES)[number];

export const FEED_HEALTHS = ['live', 'stale', 'down'] as const;
export type FeedHealth = (typeof FEED_HEALTHS)[number];

export const FEED_KINDS = ['cex', 'dex', 'sim', 'replay'] as const;
export type FeedKind = (typeof FEED_KINDS)[number];

export const TRADE_STATUSES = ['filled', 'reverted', 'failed'] as const;
export type TradeStatus = (typeof TRADE_STATUSES)[number];

export const GATE_MODES = ['lr', 'lr-or-rules', 'lr-and-rules'] as const;
export type GateMode = (typeof GATE_MODES)[number];

export const SIDES = ['buy', 'sell'] as const;
export type Side = (typeof SIDES)[number];

/** Fee breakdown carried by every quote. LP/taker fee and impact are already inside buy/sell prices. */
export interface QuoteFee {
  lpOrTakerBps: number;
  networkFeeUsd: number;
  /** Price impact (DEX) or half-spread + slippage (CEX) in bps, averaged over the two sides. */
  impactBps: number;
}

/** One quote per venue per cycle, for the configured notional (ARCHITECTURE §3.2). */
export interface VenueQuote {
  venue: string;
  chain: Chain;
  pair: Pair;
  /** Effective USD paid per 1 base when buying `notional` worth (includes LP/taker fee + impact). */
  buyPrice: number;
  /** Effective USD received per 1 base when selling (includes LP/taker fee + impact). */
  sellPrice: number;
  mid: number;
  bid?: number;
  ask?: number;
  fee: QuoteFee;
  source: QuoteSource;
  ts: number;
  latencyMs?: number;
}

export interface SolanaFeeState {
  chain: 'solana';
  ts: number;
  /** Priority fee price in micro-lamports per compute unit (p75 of recent prioritization fees). */
  cuPriceMicroLamports: bigint;
  baseFeeLamports: bigint;
  jitoTipLamports: bigint;
}

export interface EthereumFeeState {
  chain: 'ethereum';
  ts: number;
  baseFeePerGasWei: bigint;
  priorityFeePerGasWei: bigint;
}

export type NetworkFeeState = SolanaFeeState | EthereumFeeState;

/** All venue quotes of one chain observed in one cycle. */
export interface MarketSnapshot {
  chain: Chain;
  ts: number;
  quotes: readonly VenueQuote[];
  networkFee?: NetworkFeeState;
}

export interface OpportunityFees {
  buyLpOrTakerUsd: number;
  sellLpOrTakerUsd: number;
  buyNetworkFeeUsd: number;
  sellNetworkFeeUsd: number;
  /** Price impact plus CEX half-spread/slippage on both legs, measured against the venue mids. */
  impactUsd: number;
  rebalanceUsd: number;
  totalUsd: number;
}

export interface Opportunity {
  buyVenue: string;
  sellVenue: string;
  chain: Chain;
  pair: Pair;
  notionalUsd: number;
  /** Base bought on the buy venue, in smallest units. */
  baseAmount: bigint;
  /** (sellPrice / buyPrice − 1) × 1e4 on effective prices (ARCHITECTURE §3.4). */
  grossBps: number;
  /** (sell.mid / buy.mid − 1) × 1e4: the raw dislocation before any cost. */
  midSpreadBps: number;
  netUsd: number;
  netBps: number;
  /** Mid-to-mid spread (bps) at which netUsd would be exactly 0: the fee hurdle. */
  breakevenBps: number;
  fees: OpportunityFees;
  executionClass: ExecutionClass;
  ts: number;
  /** Age of the older of the two quotes at `ts`. */
  quoteAgeMs: number;
}

/** A recorded opportunity with its features and, once known, the net result after latency. */
export interface OpportunitySnapshot {
  chain: Chain;
  pairKey: string;
  buyVenue: string;
  sellVenue: string;
  ts: number;
  notionalUsd: number;
  netBps: number;
  /** Network fees of both legs in bps of notional: what a revert or a failed fill costs. */
  networkFeeBps: number;
  executionClass: ExecutionClass;
  features: FeatureVector;
  realizedNetBps: number | null;
}

export interface GateDecision {
  pass: boolean;
  mode: GateMode;
  lrPredBps: number | null;
  matchedRuleIds: string[];
  reasons: string[];
}

export interface TradeGateInfo {
  lrPredBps: number | null;
  patternIds: string[];
}

export interface PaperTrade {
  id: string;
  chain: Chain;
  buyVenue: string;
  sellVenue: string;
  pairKey: string;
  executionClass: ExecutionClass;
  notionalUsd: number;
  baseAmount: bigint;
  expectedNetUsd: number;
  realizedNetUsd: number;
  status: TradeStatus;
  latencyMs: number;
  gate: TradeGateInfo;
  ts: number;
  settledTs: number;
}

export interface VenueBalance {
  base: bigint;
  quote: bigint;
}

/** Per venue-pair statistics, shared by the paper engine and the backtest. */
export interface PairStats {
  n: number;
  hitRate: number;
  totalNetUsd: number;
  avgNetBps: number;
}

export interface PaperMetrics {
  trades: number;
  wins: number;
  losses: number;
  winRate: number;
  avgNetBps: number;
  totalNetUsd: number;
  maxDrawdownUsd: number;
  /** Keyed by `buyVenue->sellVenue`. */
  byPair: Record<string, PairStats>;
}

export interface EquityPoint {
  ts: number;
  /** Mark-to-market value of all balances. */
  equityUsd: number;
  /** Cumulative realised trading PnL (what the strategy earned, independent of price drift). */
  realizedPnlUsd: number;
}

export interface PaperSettings {
  notionalUsd: number;
  minNetBps: number;
  autoTrade: boolean;
}

export interface PaperState {
  chain: Chain;
  ts: number;
  balances: Record<string, VenueBalance>;
  markMidUsd: number | null;
  equityUsd: number;
  startingEquityUsd: number;
  /** equityUsd − startingEquityUsd: realised trading PnL plus inventory mark-to-market. */
  pnlUsd: number;
  realizedPnlUsd: number;
  inventoryPnlUsd: number;
  metrics: PaperMetrics;
  equityCurve: EquityPoint[];
  lastTrades: PaperTrade[];
  settings: PaperSettings;
  inFlight: number;
}

export interface FeedStatus {
  id: string;
  chain: Chain;
  kind: FeedKind;
  health: FeedHealth;
  source: QuoteSource;
  lastTs: number | null;
  message?: string;
}
