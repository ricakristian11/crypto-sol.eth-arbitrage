import { describe, expect, it } from 'vitest';
import * as core from './index.js';
import * as wire from './wire.js';

describe('public API surface', () => {
  it('exports what feeds, llm, api and web need', () => {
    const fns = [
      'parseUnits', 'formatUnits', 'mulBps', 'bigintToUsd', 'usdToUnits',
      'createRng', 'seedFromString',
      'venuesForChain', 'getVenue', 'findVenue', 'withFeeOverrides', 'executionClassFor', 'pairKey', 'parsePairKey', 'pairForChain',
      'solanaNetworkFeeLamports', 'ethereumNetworkFeeWei', 'networkFeeUsdFor', 'constantProductOut', 'cexFillPrice', 'virtualReservesFromTvl', 'gweiToWei',
      'quoteFromCexTick', 'quoteFromDexMid', 'quoteFromDexAmounts', 'referenceMid',
      'evaluatePair', 'findOpportunities', 'isFreshQuote',
      'realizeOutcome', 'realizeExecution', 'executionRepriceTs',
      'computeFeatures', 'describeFeatures', 'describeFeatureLines', 'emptyFeatureVector', 'featuresToArray', 'isFeatureName',
      'fitRidge', 'predict', 'solve',
      'parsePatternRule', 'safeParsePatternRule', 'evaluateRule', 'evaluateExpr', 'normalizeRule', 'stableRuleId', 'exprDepth', 'countConditions',
      'backtest', 'maxDrawdown', 'gate',
      'parsePaperConfig', 'fillFailureProbFor',
      'profileFor', 'mergeProfile', 'runSimulatedSession',
      'toWire', 'fromWire', 'parseWsEnvelope', 'parseClientMessage',
    ] as const;
    for (const name of fns) expect(typeof core[name], name).toBe('function');
    const classes = ['History', 'RidgeSignal', 'PaperEngine', 'MarketSimulator', 'CoreError', 'MoneyError', 'UnknownVenueError', 'HistoryError', 'SingularMatrixError', 'RuleError', 'PaperError'] as const;
    for (const name of classes) expect(typeof core[name], name).toBe('function');
    const values = [
      'CORE_VERSION', 'CHAINS', 'PAIRS', 'EXECUTION_CLASSES', 'TRADE_STATUSES', 'GATE_MODES', 'QUOTE_SOURCES', 'FEED_HEALTHS',
      'FEATURE_NAMES', 'REGRESSION_FEATURES', 'FEATURE_DESCRIPTIONS',
      'VENUES', 'SOLANA_VENUE_IDS', 'ETHEREUM_VENUE_IDS', 'CEX_VENUE_IDS', 'CEX_TAKER_FEE_BPS', 'DEX_LP_FEE_BPS', 'SOLANA_CU_LIMITS', 'ETHEREUM_GAS_UNITS',
      'TOKENS', 'SOL', 'USDC_SOLANA', 'WETH', 'USDC_ETHEREUM', 'SOLANA_BASE_FEE_LAMPORTS', 'ETHEREUM_BLOCK_TIME_MS', 'SOLANA_SLOT_TIME_MS',
      'DEFAULT_MAX_QUOTE_AGE_MS', 'DEFAULT_REBALANCE_COST_BPS', 'DEFAULT_SIGNAL_OPTIONS', 'RULE_LIMITS', 'EMPTY_BACKTEST',
      'DEFAULT_PAPER_CONFIG', 'DEFAULT_PAPER_CHAIN_CONFIG', 'PaperConfigSchema', 'SOLANA_PROFILE', 'ETHEREUM_PROFILE', 'DEFAULT_LR_THRESHOLD_BPS',
      'PatternRuleSchema', 'PatternRuleProposalSchema', 'ExprSchema', 'CondSchema', 'COND_OPS',
      'WsEnvelopeSchema', 'VenueQuoteWireSchema', 'OpportunityWireSchema', 'PaperStateWireSchema', 'PaperTradeWireSchema', 'SignalsWireSchema', 'PatternWireSchema', 'HealthWireSchema', 'PublicConfigWireSchema',
    ] as const;
    for (const name of values) expect(core[name], name).toBeDefined();
    expect(core.CORE_VERSION).toBe('0.1.0');
    expect(core.CEX_TAKER_FEE_BPS).toEqual({ binance: 10, coinbase: 90, kraken: 80 });
  });

  it('the wire entry point is a strict subset without engine or simulator symbols', () => {
    for (const name of Object.keys(wire)) expect(name in core, name).toBe(true);
    for (const name of ['PaperEngine', 'MarketSimulator', 'History', 'runSimulatedSession', 'RidgeSignal']) {
      expect(name in wire, name).toBe(false);
    }
  });
});
