import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { opportunity, quote, snapshot } from './__fixtures__/market.js';
import { emptyFeatureVector } from './features/names.js';
import { History } from './history.js';
import { parsePaperConfig } from './paper/config.js';
import { PaperEngine } from './paper/engine.js';
import { RidgeSignal } from './regression/walkForward.js';
import { createRng } from './rng.js';
import { gate } from './strategy.js';
import type { FeedStatus, GateDecision, PaperState, PaperTrade } from './types.js';
import {
  BacktestResultWireSchema,
  ChainWireSchema,
  ClientMessageSchema,
  HealthWireSchema,
  MineRequestWireSchema,
  ModelsWireSchema,
  OpportunityViewWireSchema,
  OpportunityWireSchema,
  PaperSettingsPatchWireSchema,
  PaperStateWireSchema,
  PaperTradeWireSchema,
  PaperTradesWireSchema,
  PricesWireSchema,
  TradesQueryWireSchema,
  ChainQueryWireSchema,
  PatternUpdateWireSchema,
  PatternWireSchema,
  PublicConfigWireSchema,
  SelectModelWireSchema,
  SignalsWireSchema,
  FeedStatusWireSchema,
  VenueQuoteWireSchema,
  WsEnvelopeSchema,
  MAX_BIGINT_STRING_CHARS,
  bigintString,
  fromWire,
  opportunityFromWire,
  opportunityToWire,
  paperStateFromWire,
  paperStateToWire,
  paperTradeFromWire,
  paperTradeToWire,
  parseClientMessage,
  parseWsEnvelope,
  toWire,
} from './wire.js';

const T0 = 1_700_000_000_000;

/** Runs one filled, one reverted and one inventory trade through a real engine so samples are genuine. */
function liveState(): { state: PaperState; trades: PaperTrade[]; decision: GateDecision } {
  const config = parsePaperConfig({
    chains: {
      solana: { latencyMs: 1_000, fillFailureProb: 0 },
      ethereum: { latencyMs: 1, fillFailureProb: 0 },
    },
  });
  const e = new PaperEngine(config, createRng(1), 'solana');
  const h = new History('solana', 50);
  const mk = (sell: number, ts: number) => [
    quote('raydium', 100, { feeBps: 0, networkFeeUsd: 0.01, ts }),
    quote('orca', sell, { feeBps: 0, networkFeeUsd: 0.01, ts }),
    quote('binance', sell, { feeBps: 0, ts }),
  ];
  h.push(snapshot(T0, mk(101, T0)));
  e.observeMid(100, T0);
  const q = h.quotesAt(T0)!;
  const features = { ...emptyFeatureVector(), spread_bps: 100 };
  const decision = gate(opportunity(q[0]!, q[1]!), features, {
    mode: 'lr',
    lrPredBps: 3,
    lrThresholdBps: 2,
    activeRules: [],
  });
  e.consider(opportunity(q[0]!, q[1]!), decision, T0);
  e.consider(opportunity(q[0]!, q[2]!), decision, T0);
  h.push(snapshot(T0 + 1_000, mk(99.8, T0 + 1_000)));
  e.settle(T0 + 1_000, h);
  return { state: e.state(), trades: e.trades(), decision };
}

describe('bigint-bearing converters round-trip', () => {
  it('Opportunity', () => {
    const opp = opportunity(
      quote('binance', 100, { ts: T0 }),
      quote('orca', 100.3, { ts: T0, networkFeeUsd: 0.02 }),
    );
    const wire = opportunityToWire(opp);
    expect(wire.baseAmount).toBe(opp.baseAmount.toString());
    expect(() => JSON.stringify(wire)).not.toThrow();
    expect(OpportunityWireSchema.parse(JSON.parse(JSON.stringify(wire)))).toEqual(wire);
    expect(opportunityFromWire(wire)).toEqual(opp);
    expect(fromWire(toWire(opp))).toEqual(opp);
    expect(toWire(opp)).toEqual(wire);
    // the converter copies: mutating the wire object never touches the domain object
    wire.fees.totalUsd = -1;
    expect(opp.fees.totalUsd).not.toBe(-1);
  });

  it('PaperTrade and PaperState (including nested trades, balances and per-pair metrics)', () => {
    const { state, trades } = liveState();
    expect(trades).toHaveLength(2);
    expect(trades.map((t) => t.status).sort()).toEqual(['filled', 'reverted']);
    for (const t of trades) {
      const w = paperTradeToWire(t);
      expect(PaperTradeWireSchema.parse(JSON.parse(JSON.stringify(w)))).toEqual(w);
      expect(paperTradeFromWire(w)).toEqual(t);
      expect(fromWire(toWire(t))).toEqual(t);
    }
    const w = paperStateToWire(state);
    expect(w.balances.raydium).toEqual({
      base: state.balances.raydium!.base.toString(),
      quote: state.balances.raydium!.quote.toString(),
    });
    expect(Object.keys(w.metrics.byPair)).toEqual(['raydium->orca', 'raydium->binance']);
    const parsed = PaperStateWireSchema.parse(JSON.parse(JSON.stringify(w)));
    expect(parsed).toEqual(w);
    expect(paperStateFromWire(w)).toEqual(state);
    expect(fromWire(toWire(state))).toEqual(state);
    w.metrics.byPair['raydium->orca']!.n = 99;
    expect(state.metrics.byPair['raydium->orca']!.n).toBe(1);
  });

  it('bigintString accepts decimal integers only', () => {
    expect(bigintString.safeParse('123').success).toBe(true);
    expect(bigintString.safeParse('-9007199254740993000').success).toBe(true);
    expect(bigintString.safeParse('1.5').success).toBe(false);
    expect(bigintString.safeParse('1e3').success).toBe(false);
    expect(bigintString.safeParse('').success).toBe(false);
  });

  it('bigintString caps the length so BigInt() never parses an unbounded string', () => {
    expect(bigintString.safeParse('9'.repeat(MAX_BIGINT_STRING_CHARS)).success).toBe(true);
    expect(bigintString.safeParse(`-${'9'.repeat(MAX_BIGINT_STRING_CHARS - 1)}`).success).toBe(
      true,
    );
    expect(bigintString.safeParse('9'.repeat(MAX_BIGINT_STRING_CHARS + 1)).success).toBe(false);
    expect(bigintString.safeParse('1'.repeat(1_000_000)).success).toBe(false);
  });
});

describe('§6 payload schemas parse genuine samples', () => {
  const { state, trades, decision } = liveState();
  const quotes = [quote('raydium', 100, { ts: T0 }), quote('binance', 100.1, { ts: T0 })];
  const opp = opportunity(quotes[0]!, quotes[1]!);
  const feed: FeedStatus = {
    id: 'sim',
    chain: 'solana',
    kind: 'sim',
    health: 'live',
    source: 'simulated',
    lastTs: T0,
  };
  const signal = new RidgeSignal({ minSamples: 3, lambda: 1 });
  for (let i = 0; i < 5; i += 1)
    signal.addSample({ ...emptyFeatureVector(), spread_bps: i, vol_20: i * i }, i);
  const signals = {
    chain: 'solana',
    coefficients: signal.coefficients(),
    intercept: signal.intercept(),
    metrics: signal.metrics(),
    lastPredBps: signal.predict(emptyFeatureVector()),
    samples: signal.size,
    lambda: 1,
    refitEvery: 10,
    window: 500,
  };
  const pattern = {
    rule: {
      id: 'rule_1',
      name: 'n',
      hypothesis: 'h',
      chain: 'any',
      when: { feature: 'spread_bps', op: '>', value: 1 },
      minNetBps: 1,
      maxNotionalUsd: 100,
      expectedEdgeBps: 1,
      confidence: 0.5,
    },
    score: {
      n: 3,
      hitRate: 0.5,
      totalNetUsd: 1,
      avgNetBps: 2,
      maxDrawdownUsd: 0,
      sharpeLike: 0.1,
      byPair: { 'a->b': { n: 3, hitRate: 0.5, totalNetUsd: 1, avgNetBps: 2 } },
    },
    status: 'candidate',
    source: { provider: 'mock', model: 'mock-1', minedAt: T0 },
  };
  const llm = {
    enabled: true,
    provider: 'mock',
    selectedModel: 'mock-1',
    allowedModels: ['mock-1'],
  };

  it('REST bodies and responses', () => {
    expect(VenueQuoteWireSchema.parse(quotes[0])).toEqual(quotes[0]);
    expect(
      OpportunityViewWireSchema.parse({ ...opportunityToWire(opp), gate: decision }),
    ).toMatchObject({ gate: { pass: true } });
    expect(
      OpportunityViewWireSchema.parse({ ...opportunityToWire(opp), gate: null }).gate,
    ).toBeNull();
    expect(PaperStateWireSchema.parse(paperStateToWire(state)).metrics.trades).toBe(2);
    expect(PaperTradeWireSchema.safeParse(paperTradeToWire(trades[0]!)).success).toBe(true);
    expect(PaperSettingsPatchWireSchema.parse({ notionalUsd: 500 })).toEqual({ notionalUsd: 500 });
    expect(PaperSettingsPatchWireSchema.parse({})).toEqual({});
    expect(PaperSettingsPatchWireSchema.safeParse({ notionalUsd: 0 }).success).toBe(false);
    expect(SignalsWireSchema.parse(signals)).toEqual(signals); // exhaustive record: every feature name present
    expect(
      SignalsWireSchema.safeParse({ ...signals, coefficients: { spread_bps: 1 } }).success,
    ).toBe(false);
    expect(
      SignalsWireSchema.parse({
        ...signals,
        coefficients: null,
        intercept: null,
        lastPredBps: null,
      }).coefficients,
    ).toBeNull();
    expect(PatternWireSchema.parse(pattern)).toEqual(pattern);
    expect(PatternWireSchema.safeParse({ ...pattern, status: 'live' }).success).toBe(false);
    expect(BacktestResultWireSchema.parse(pattern.score)).toEqual(pattern.score);
    expect(FeedStatusWireSchema.parse(feed)).toEqual(feed);
    expect(
      HealthWireSchema.parse({
        ok: true,
        env: 'dev',
        ts: T0,
        uptimeSec: 1,
        version: '0.1.0',
        chains: {
          solana: { source: 'simulated', feeds: [feed] },
          ethereum: { source: 'down', feeds: [] },
        },
        llm,
      }).ok,
    ).toBe(true);
    expect(
      PublicConfigWireSchema.parse({
        env: 'prod',
        chains: ['solana', 'ethereum'],
        activeChain: 'solana',
        notionalUsd: 1_000,
        minNetBps: 5,
        lrThresholdBps: 2,
        gateMode: 'lr',
        llm,
      }).env,
    ).toBe('prod');
    expect(ChainWireSchema.parse({ chain: 'ethereum' })).toEqual({ chain: 'ethereum' });
    expect(ChainWireSchema.safeParse({ chain: 'bitcoin' }).success).toBe(false);
    expect(MineRequestWireSchema.parse({})).toEqual({});
    expect(MineRequestWireSchema.parse({ model: 'claude-haiku-5-5' })).toEqual({
      model: 'claude-haiku-5-5',
    });
    expect(PatternUpdateWireSchema.parse({ active: true })).toEqual({ active: true });
    expect(SelectModelWireSchema.safeParse({ model: '' }).success).toBe(false);
    expect(
      ModelsWireSchema.parse({ selected: null, allowed: [{ id: 'm', label: 'M', default: true }] })
        .allowed,
    ).toHaveLength(1);
  });

  it('query parameters and list responses', () => {
    expect(ChainQueryWireSchema.parse({})).toEqual({});
    expect(ChainQueryWireSchema.parse({ chain: 'ethereum' })).toEqual({ chain: 'ethereum' });
    expect(ChainQueryWireSchema.safeParse({ chain: 'btc' }).success).toBe(false);
    expect(TradesQueryWireSchema.parse({ limit: '50', chain: 'solana' })).toEqual({
      limit: 50,
      chain: 'solana',
    });
    expect(TradesQueryWireSchema.parse({})).toEqual({});
    for (const limit of ['abc', '-1', '0', '1.5', '10001']) {
      expect(TradesQueryWireSchema.safeParse({ limit }).success, limit).toBe(false);
    }
    expect(PricesWireSchema.parse(quotes)).toEqual(quotes);
    expect(PricesWireSchema.safeParse([{ venue: 'x' }]).success).toBe(false);
    // prices must be positive: a zero or negative price in a replay file cannot be priced
    for (const patch of [
      { mid: 0 },
      { mid: -1 },
      { buyPrice: 0 },
      { sellPrice: -0.5 },
      { bid: 0 },
      { ask: -1 },
      { mid: Number.NaN },
      { buyPrice: Number.POSITIVE_INFINITY },
    ]) {
      expect(
        VenueQuoteWireSchema.safeParse({ ...quotes[0], ...patch }).success,
        JSON.stringify(Object.keys(patch)),
      ).toBe(false);
    }
    expect(PaperTradesWireSchema.parse(trades.map(paperTradeToWire))).toHaveLength(2);
    expect(PaperTradesWireSchema.safeParse(trades).success).toBe(false); // bigint baseAmount must be a string
  });

  it('WebSocket envelopes form a discriminated union on type', () => {
    const env = (type: string, payload: unknown) => ({ type, chain: 'solana', ts: T0, payload });
    const stateWire = paperStateToWire(state);
    const oppView = { ...opportunityToWire(opp), gate: decision };
    const ok = [
      env('snapshot', {
        quotes,
        opportunities: [oppView],
        paperState: stateWire,
        feeds: [feed],
        patterns: [pattern],
        signals,
      }),
      env('quotes', quotes),
      env('opportunities', [oppView]),
      env('trade', paperTradeToWire(trades[0]!)),
      env('paper_state', stateWire),
      env('feed_status', [feed]),
      env('patterns', [pattern]),
      env('chain_changed', { chain: 'ethereum' }),
      env('signals', signals),
    ];
    for (const e of ok) {
      const parsed = parseWsEnvelope(JSON.parse(JSON.stringify(e)));
      expect(parsed.type).toBe(e.type);
      expect(parsed.chain).toBe('solana');
    }
    expect(WsEnvelopeSchema.options).toHaveLength(9);
    expect(WsEnvelopeSchema.safeParse(env('nope', {})).success).toBe(false);
    expect(WsEnvelopeSchema.safeParse(env('quotes', stateWire)).success).toBe(false);
    expect(WsEnvelopeSchema.safeParse(env('trade', [paperTradeToWire(trades[0]!)])).success).toBe(
      false,
    );
    expect(WsEnvelopeSchema.safeParse({ ...env('quotes', quotes), chain: 'btc' }).success).toBe(
      false,
    );
    expect(parseClientMessage({ type: 'hello' })).toEqual({ type: 'hello' });
    expect(parseClientMessage({ type: 'hello', chain: 'ethereum' })).toEqual({
      type: 'hello',
      chain: 'ethereum',
    });
    expect(ClientMessageSchema.safeParse({ type: 'bye' }).success).toBe(false);
  });
});

describe('module hygiene', () => {
  it('wire.ts imports only zod, schemas and types: never the simulator or the paper engine', () => {
    const src = readFileSync(new URL('./wire.ts', import.meta.url), 'utf8');
    const imports = [...src.matchAll(/^import .* from '([^']+)';$/gm)].map((m) => m[1]!);
    expect(imports).toEqual([
      'zod',
      './features/names.js',
      './rules/schema.js',
      './types.js',
      './venues.js',
    ]);
    expect(src).not.toMatch(/from '\.\/(sim|paper|history|arbitrage)/);
  });
});
