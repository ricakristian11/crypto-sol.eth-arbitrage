import {
  ChainWireSchema,
  HealthWireSchema,
  ModelsWireSchema,
  OpportunityViewWireSchema,
  PaperSettingsWireSchema,
  PaperStateWireSchema,
  PaperTradesWireSchema,
  PatternWireSchema,
  PricesWireSchema,
  PublicConfigWireSchema,
  SignalsWireSchema,
} from '@arb/core';
import { afterEach, describe, expect, it } from 'vitest';
import { MineResponseWireSchema } from '../runtime/mineResponse.js';
import { SECURITY_HEADERS } from '../server.js';
import { createTestServer, type TestServer } from '../testing/testServer.js';

let server: TestServer | null = null;
afterEach(async () => {
  await server?.close();
  server = null;
});

async function dev(env: Record<string, string> = {}): Promise<TestServer> {
  server = await createTestServer(env);
  return server;
}

interface ErrorBody {
  error: { code: string; message: string; issues?: { path: string; message: string }[] };
}

describe('system routes', () => {
  it('GET /api/health matches the wire schema and reports simulated feeds', async () => {
    const { app } = await dev();
    const res = await app.inject({ method: 'GET', url: '/api/health' });
    expect(res.statusCode).toBe(200);
    const body = HealthWireSchema.parse(res.json());
    expect(body.ok).toBe(true);
    expect(body.env).toBe('dev');
    expect(body.chains.solana.source).toBe('simulated');
    expect(body.chains.solana.feeds.length).toBe(7);
    expect(body.chains.ethereum.feeds.every((f) => f.source === 'simulated')).toBe(true);
    expect(body.llm).toMatchObject({
      enabled: true,
      provider: 'mock',
      selectedModel: 'claude-opus-5-5',
    });
    expect(body.llm.allowedModels).toContain('claude-opus-5-5');
  });

  it('GET /api/config is the redacted public config', async () => {
    const { app } = await dev({ LLM_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: 'sk-ant-secret' });
    const res = await app.inject({ method: 'GET', url: '/api/config' });
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain('sk-ant-secret');
    const body = PublicConfigWireSchema.parse(res.json());
    expect(body.activeChain).toBe('solana');
    expect(body.llm.provider).toBe('anthropic');
    expect(body.llm.allowedModels.length).toBeGreaterThan(0);
  });

  it('GET/PUT /api/chain switch the view; invalid chains are 400 without a stack', async () => {
    const { app } = await dev();
    expect(ChainWireSchema.parse((await app.inject({ url: '/api/chain' })).json())).toEqual({
      chain: 'solana',
    });
    const put = await app.inject({
      method: 'PUT',
      url: '/api/chain',
      payload: { chain: 'ethereum' },
    });
    expect(put.statusCode).toBe(200);
    expect(put.json()).toEqual({ chain: 'ethereum' });
    expect((await app.inject({ url: '/api/chain' })).json()).toEqual({ chain: 'ethereum' });
    expect((await app.inject({ url: '/api/config' })).json()).toMatchObject({
      activeChain: 'ethereum',
    });

    const bad = await app.inject({
      method: 'PUT',
      url: '/api/chain',
      payload: { chain: 'bitcoin' },
    });
    expect(bad.statusCode).toBe(400);
    const body = bad.json<ErrorBody>();
    expect(body.error.code).toBe('validation_error');
    expect(body.error.issues?.[0]?.path).toBe('chain');
    expect(bad.body).not.toMatch(/at .*\.ts:\d+/);
    const extra = await app.inject({
      method: 'PUT',
      url: '/api/chain',
      payload: { chain: 'solana', x: 1 },
    });
    expect(extra.statusCode).toBe(400);
    const notJson = await app.inject({
      method: 'PUT',
      url: '/api/chain',
      payload: 'chain=solana',
      headers: { 'content-type': 'text/plain' },
    });
    expect(notJson.statusCode).toBe(415);
  });

  it('answers 404 as JSON for unknown routes and 405 with Allow for wrong methods', async () => {
    const { app } = await dev();
    const missing = await app.inject({ url: '/api/nope' });
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toEqual({ error: { code: 'not_found', message: 'route not found' } });
    const wrong = await app.inject({ method: 'DELETE', url: '/api/chain' });
    expect(wrong.statusCode).toBe(405);
    expect(wrong.headers.allow).toContain('GET');
    expect(wrong.headers.allow).toContain('PUT');
    const wrongParam = await app.inject({ method: 'POST', url: '/api/patterns/rule_x' });
    expect(wrongParam.statusCode).toBe(405);
    const spa = await app.inject({ url: '/dashboard' });
    expect(spa.statusCode).toBe(404);
  });

  it('sets the security headers on every response and respects CORS config', async () => {
    const { app } = await dev();
    for (const url of ['/api/health', '/api/nope']) {
      const res = await app.inject({ url, headers: { origin: 'https://evil.example.com' } });
      for (const [name, value] of Object.entries(SECURITY_HEADERS))
        expect(res.headers[name]).toBe(value);
      expect(res.headers['strict-transport-security']).toBeUndefined();
      expect(res.headers['access-control-allow-origin']).toBe('*');
    }
  });

  it('rejects oversized bodies with 413', async () => {
    const { app } = await dev();
    const res = await app.inject({
      method: 'PUT',
      url: '/api/chain',
      payload: { chain: 'solana', pad: 'x'.repeat(20_000) },
    });
    expect(res.statusCode).toBe(413);
    expect(res.json<ErrorBody>().error.code).toBe('payload_too_large');
  });
});

describe('market routes', () => {
  it('GET /api/prices returns badged quotes that change between ticks', async () => {
    const { app, ticks } = await dev();
    const first = PricesWireSchema.parse(
      (await app.inject({ url: '/api/prices?chain=solana' })).json(),
    );
    expect(first.length).toBe(7);
    expect(first.every((q) => q.source === 'simulated' && q.chain === 'solana')).toBe(true);
    ticks(2);
    const second = PricesWireSchema.parse(
      (await app.inject({ url: '/api/prices?chain=solana' })).json(),
    );
    expect(second.length).toBe(7);
    expect(second.map((q) => q.ts)).not.toEqual(first.map((q) => q.ts));
    expect(second.map((q) => q.mid)).not.toEqual(first.map((q) => q.mid));
    const eth = PricesWireSchema.parse(
      (await app.inject({ url: '/api/prices?chain=ethereum' })).json(),
    );
    expect(eth.every((q) => q.pair === 'ETH/USDC')).toBe(true);
    expect((await app.inject({ url: '/api/prices?chain=doge' })).statusCode).toBe(400);
    expect((await app.inject({ url: '/api/prices?chain=solana&foo=1' })).statusCode).toBe(400);
  });

  it('GET /api/opportunities carries the fee breakdown, breakeven and gate decision', async () => {
    const { app, ticks } = await dev();
    ticks(3);
    const res = await app.inject({ url: '/api/opportunities' });
    expect(res.statusCode).toBe(200);
    const opps = OpportunityViewWireSchema.array().parse(res.json());
    expect(opps.length).toBe(42);
    const top = opps[0]!;
    expect(top.fees.totalUsd).toBeGreaterThan(0);
    expect(Number.isFinite(top.breakevenBps)).toBe(true);
    expect(top.gate).not.toBeNull();
    expect(top.gate?.mode).toBe('lr-or-rules');
    expect(top.gate?.reasons.length).toBeGreaterThan(0);
    for (let i = 1; i < opps.length; i += 1)
      expect(opps[i]!.netUsd).toBeLessThanOrEqual(opps[i - 1]!.netUsd);
    expect(opps.filter((o) => o.gate !== null).length).toBeGreaterThanOrEqual(12);
  });

  it('GET /api/signals reports the regression state', async () => {
    const { app, ticks } = await dev();
    ticks(150);
    const body = SignalsWireSchema.parse(
      (await app.inject({ url: '/api/signals?chain=solana' })).json(),
    );
    expect(body.chain).toBe('solana');
    expect(body.samples).toBeGreaterThan(0);
    expect(body.refitEvery).toBe(10);
  });
});

describe('paper routes', () => {
  it('state, trades, settings and reset', async () => {
    const { app, ticks } = await dev();
    ticks(5);
    const state = PaperStateWireSchema.parse(
      (await app.inject({ url: '/api/paper/state' })).json(),
    );
    expect(state.chain).toBe('solana');
    expect(state.startingEquityUsd).toBeCloseTo(70_000, 0);
    expect(Object.keys(state.balances)).toHaveLength(7);
    expect(state.settings).toEqual({ notionalUsd: 1_000, minNetBps: 5, autoTrade: true });

    const trades = PaperTradesWireSchema.parse(
      (await app.inject({ url: '/api/paper/trades?limit=10' })).json(),
    );
    expect(trades.length).toBeLessThanOrEqual(10);
    expect((await app.inject({ url: '/api/paper/trades?limit=0' })).statusCode).toBe(400);
    expect((await app.inject({ url: '/api/paper/trades?limit=abc' })).statusCode).toBe(400);

    const put = await app.inject({
      method: 'PUT',
      url: '/api/paper/settings?chain=solana',
      payload: { notionalUsd: 1_000, minNetBps: 7, autoTrade: false },
    });
    expect(put.statusCode).toBe(200);
    expect(PaperSettingsWireSchema.parse(put.json())).toEqual({
      notionalUsd: 1_000,
      minNetBps: 7,
      autoTrade: false,
    });
    expect(
      (
        await app.inject({
          method: 'PUT',
          url: '/api/paper/settings',
          payload: { notionalUsd: 0.5 },
        })
      ).statusCode,
    ).toBe(400);
    // The notional is tied to the size the feeds quote for (NOTIONAL_USD): impact and slippage in
    // every VenueQuote are computed for that size, so a different paper notional is rejected.
    const resized = await app.inject({
      method: 'PUT',
      url: '/api/paper/settings',
      payload: { notionalUsd: 2_500 },
    });
    expect(resized.statusCode).toBe(400);
    expect(resized.json<ErrorBody>().error.message).toContain('quoted notional 1000');
    expect(
      PaperStateWireSchema.parse((await app.inject({ url: '/api/paper/state' })).json()).settings
        .notionalUsd,
    ).toBe(1_000);
    expect(
      (await app.inject({ method: 'PUT', url: '/api/paper/settings', payload: { minNetBps: -1 } }))
        .statusCode,
    ).toBe(400);
    expect(
      (await app.inject({ method: 'PUT', url: '/api/paper/settings', payload: { bogus: 1 } }))
        .statusCode,
    ).toBe(400);
    ticks(1);
    const opps = OpportunityViewWireSchema.array().parse(
      (await app.inject({ url: '/api/opportunities' })).json(),
    );
    expect(opps[0]?.notionalUsd).toBe(1_000);

    const reset = await app.inject({ method: 'POST', url: '/api/paper/reset', payload: {} });
    expect(reset.statusCode).toBe(200);
    const after = PaperStateWireSchema.parse(reset.json());
    expect(after.metrics.trades).toBe(0);
    expect(after.lastTrades).toEqual([]);
    expect(after.settings.notionalUsd).toBe(1_000);
    // The ledger is re-seeded at the last observed mid in the same call: the response must not
    // show an empty $0.00 ledger until the next tick.
    expect(after.startingEquityUsd).toBeCloseTo(70_000, 0);
    expect(after.equityUsd).toBeCloseTo(after.startingEquityUsd, 6);
    expect(after.pnlUsd).toBeCloseTo(0, 6);
    expect(after.equityCurve).toHaveLength(1);
    for (const bal of Object.values(after.balances)) expect(BigInt(bal.quote)).toBeGreaterThan(0n);
    expect(
      (await app.inject({ method: 'POST', url: '/api/paper/reset', payload: { x: 1 } })).statusCode,
    ).toBe(400);
  });

  it('eventually settles paper trades on the simulated Solana feed', async () => {
    const { app, ticks } = await dev();
    // The regression needs 20 realised samples before it can pass anything (seed 7: ≈ 520 ticks).
    ticks(600);
    const trades = PaperTradesWireSchema.parse(
      (await app.inject({ url: '/api/paper/trades' })).json(),
    );
    expect(trades.length).toBeGreaterThan(0);
    expect(trades.every((t) => ['filled', 'reverted', 'failed'].includes(t.status))).toBe(true);
    const state = PaperStateWireSchema.parse(
      (await app.inject({ url: '/api/paper/state' })).json(),
    );
    expect(state.metrics.trades).toBe(trades.length);
  });
});

describe('patterns and models (dev)', () => {
  it('lists, mines with the mock provider, and activates/deactivates', async () => {
    const { app, ticks } = await dev({ LLM_MIN_SAMPLES: '1' });
    ticks(90);
    expect(
      PatternWireSchema.array().parse((await app.inject({ url: '/api/patterns' })).json()),
    ).toEqual([]);

    const mine = await app.inject({
      method: 'POST',
      url: '/api/patterns/mine?chain=solana',
      payload: {},
    });
    expect(mine.statusCode).toBe(200);
    const result = MineResponseWireSchema.parse(mine.json());
    expect(result.provider).toBe('mock');
    expect(result.patterns.length).toBeGreaterThanOrEqual(2);
    expect(result.refusal).toBeNull();
    expect(result.usage.costUsd).toBe(0);

    const list = PatternWireSchema.array().parse(
      (await app.inject({ url: '/api/patterns?chain=solana' })).json(),
    );
    expect(list.length).toBe(result.patterns.length);
    expect(
      PatternWireSchema.array().parse(
        (await app.inject({ url: '/api/patterns?chain=ethereum' })).json(),
      ),
    ).toEqual([]);

    const eligible = list.find((p) => p.score !== null && p.score.n >= 1 && p.score.avgNetBps > 0);
    const ineligible = list.find(
      (p) => p.score === null || p.score.n < 1 || p.score.avgNetBps <= 0,
    );
    if (eligible !== undefined) {
      const on = await app.inject({
        method: 'PUT',
        url: `/api/patterns/${eligible.rule.id}`,
        payload: { active: true },
      });
      expect(on.statusCode).toBe(200);
      expect(PatternWireSchema.parse(on.json()).status).toBe('active');
      const off = await app.inject({
        method: 'PUT',
        url: `/api/patterns/${eligible.rule.id}`,
        payload: { active: false },
      });
      expect(off.statusCode).toBe(200);
      expect(PatternWireSchema.parse(off.json()).status).toBe('candidate');
    }
    if (ineligible !== undefined) {
      const on = await app.inject({
        method: 'PUT',
        url: `/api/patterns/${ineligible.rule.id}`,
        payload: { active: true },
      });
      expect(on.statusCode).toBe(409);
      expect(on.json<ErrorBody>().error.code).toBe('not_eligible');
    }
    expect(
      (
        await app.inject({
          method: 'PUT',
          url: '/api/patterns/rule_nope',
          payload: { active: true },
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: 'PUT',
          url: '/api/patterns/bad%20id',
          payload: { active: true },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await app.inject({
          method: 'PUT',
          url: `/api/patterns/${list[0]!.rule.id}`,
          payload: { active: 'yes' },
        })
      ).statusCode,
    ).toBe(400);
  });

  it('rate limits mining per address and rejects unknown models', async () => {
    const { app, clock } = await dev();
    expect(
      (await app.inject({ method: 'POST', url: '/api/patterns/mine', payload: { model: 'gpt-5' } }))
        .statusCode,
    ).toBe(400);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/patterns/mine',
          payload: { model: 'claude-haiku-5-5' },
        })
      ).statusCode,
    ).toBe(200);
    const limited = await app.inject({ method: 'POST', url: '/api/patterns/mine', payload: {} });
    expect(limited.statusCode).toBe(429);
    expect(limited.headers['retry-after']).toBe('30');
    clock.advance(30_000);
    expect(
      (await app.inject({ method: 'POST', url: '/api/patterns/mine', payload: {} })).statusCode,
    ).toBe(200);
    expect(
      (await app.inject({ method: 'POST', url: '/api/patterns/mine', payload: { extra: true } }))
        .statusCode,
    ).toBe(429);
  });

  it('GET/PUT /api/models', async () => {
    const { app } = await dev();
    const models = ModelsWireSchema.parse((await app.inject({ url: '/api/models' })).json());
    expect(models.selected).toBe('claude-opus-5-5');
    expect(models.allowed.filter((m) => m.default).map((m) => m.id)).toEqual(['claude-opus-5-5']);
    const put = await app.inject({
      method: 'PUT',
      url: '/api/models/selected',
      payload: { model: 'claude-haiku-5-5' },
    });
    expect(put.statusCode).toBe(200);
    expect(ModelsWireSchema.parse(put.json()).selected).toBe('claude-haiku-5-5');
    expect((await app.inject({ url: '/api/config' })).json()).toMatchObject({
      llm: { selectedModel: 'claude-haiku-5-5' },
    });
    expect(
      (
        await app.inject({
          method: 'PUT',
          url: '/api/models/selected',
          payload: { model: 'gpt-5' },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (await app.inject({ method: 'PUT', url: '/api/models/selected', payload: {} })).statusCode,
    ).toBe(400);
  });
});

describe('prod', () => {
  it('403 for mining and models, LLM not loaded, HSTS on, gate lr', async () => {
    const { app, loadLlm, orchestrator } = await dev({
      APP_ENV: 'prod',
      CORS_ORIGIN: 'https://arb.example.com',
      FEEDS: 'simulated',
      ALLOW_SIMULATED_IN_PROD: 'true',
    });
    expect(loadLlm).not.toHaveBeenCalled();
    expect(orchestrator.llmLoaded).toBe(false);
    const mine = await app.inject({ method: 'POST', url: '/api/patterns/mine', payload: {} });
    expect(mine.statusCode).toBe(403);
    expect(mine.json<ErrorBody>().error.code).toBe('llm_disabled');
    expect((await app.inject({ url: '/api/models' })).statusCode).toBe(403);
    expect(
      (
        await app.inject({
          method: 'PUT',
          url: '/api/models/selected',
          payload: { model: 'claude-haiku-5-5' },
        })
      ).statusCode,
    ).toBe(403);
    expect(loadLlm).not.toHaveBeenCalled();

    const health = HealthWireSchema.parse((await app.inject({ url: '/api/health' })).json());
    expect(health.env).toBe('prod');
    expect(health.llm).toEqual({
      enabled: false,
      provider: 'off',
      selectedModel: null,
      allowedModels: [],
    });
    expect(health.chains.solana.feeds.every((f) => f.source === 'simulated')).toBe(true);
    const config = PublicConfigWireSchema.parse((await app.inject({ url: '/api/config' })).json());
    expect(config.gateMode).toBe('lr');
    const res = await app.inject({
      url: '/api/health',
      headers: { origin: 'https://arb.example.com' },
    });
    expect(res.headers['strict-transport-security']).toBeDefined();
    expect(res.headers['access-control-allow-origin']).toBe('https://arb.example.com');
    const other = await app.inject({
      url: '/api/health',
      headers: { origin: 'https://evil.example.com' },
    });
    expect(other.headers['access-control-allow-origin']).toBeUndefined();
    const opps = OpportunityViewWireSchema.array().parse(
      (await app.inject({ url: '/api/opportunities' })).json(),
    );
    expect(opps[0]?.gate?.mode).toBe('lr');
  });
});
