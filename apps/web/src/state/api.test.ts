import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CANDIDATE_PATTERN,
  PAPER_STATE,
  PATTERN,
  SOLANA_QUOTES,
  health,
} from '../__fixtures__/wire.js';
import { jsonResponse, stubFetch } from '../test/helpers.js';
import {
  errorMessageFrom,
  getHealth,
  getPaperTrades,
  getPrices,
  parseMineResult,
  postMine,
  putChain,
  putPaperSettings,
} from './api.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('request helpers', () => {
  it('validates a good response with the wire schema', async () => {
    const { calls } = stubFetch({ '/api/prices': SOLANA_QUOTES });
    const res = await getPrices('solana');
    expect(res).toEqual({ ok: true, data: SOLANA_QUOTES });
    expect(calls[0]?.url).toBe('/api/prices?chain=solana');
    expect(calls[0]?.method).toBe('GET');
  });

  it('passes the limit and chain query', async () => {
    const { calls } = stubFetch({ '/api/paper/trades': [] });
    await getPaperTrades('ethereum', 50);
    expect(calls[0]?.url).toBe('/api/paper/trades?chain=ethereum&limit=50');
  });

  it('sends JSON bodies on mutations', async () => {
    const { calls } = stubFetch({ '/api/chain': { chain: 'ethereum' }, '/api/paper/settings': {} });
    const res = await putChain('ethereum');
    expect(res).toEqual({ ok: true, data: { chain: 'ethereum' } });
    expect(calls[0]).toEqual({ url: '/api/chain', method: 'PUT', body: { chain: 'ethereum' } });
    await putPaperSettings('solana', { minNetBps: 3 });
    expect(calls[1]).toEqual({
      url: '/api/paper/settings?chain=solana',
      method: 'PUT',
      body: { minNetBps: 3 },
    });
  });

  it('turns a schema mismatch into an error result instead of throwing', async () => {
    stubFetch({ '/api/prices': [{ venue: 'x' }] });
    const res = await getPrices('solana');
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.status).toBe(200);
    expect(res.error.message).toMatch(/Unexpected response from \/api\/prices/);
  });

  it('surfaces the API error envelope and HTTP status', async () => {
    stubFetch({
      '/api/chain': () => jsonResponse({ error: { code: 'forbidden', message: 'prod' } }, 403),
      '/api/prices': () => new Response('<html>', { status: 502 }),
    });
    const chain = await putChain('solana');
    expect(chain).toEqual({ ok: false, error: { status: 403, message: 'forbidden: prod' } });
    const prices = await getPrices('solana');
    expect(prices).toEqual({
      ok: false,
      error: { status: 502, message: 'HTTP 502 from /api/prices?chain=solana' },
    });
  });

  it('reads the health report from a 503 (tick loop stalled) but not from any other 503', async () => {
    // The API answers 503 with the full HealthWire when a chain stopped ticking: the dashboard must
    // keep its feed statuses instead of showing "HTTP 503".
    const stalled = health({ ok: false });
    stubFetch({ '/api/health': () => jsonResponse(stalled, 503) });
    expect(await getHealth()).toEqual({ ok: true, data: stalled });

    // A 503 that is not a health report (server closing, proxy) is still an error.
    stubFetch({
      '/api/health': () =>
        jsonResponse({ statusCode: 503, error: 'Service Unavailable', message: 'closing' }, 503),
    });
    expect(await getHealth()).toEqual({
      ok: false,
      error: { status: 503, message: 'Service Unavailable' },
    });
    stubFetch({ '/api/health': () => new Response('<html>', { status: 503 }) });
    expect(await getHealth()).toEqual({
      ok: false,
      error: { status: 503, message: 'HTTP 503 from /api/health' },
    });
    // Other statuses never count as a payload, whatever the body.
    stubFetch({ '/api/health': () => jsonResponse(stalled, 500) });
    expect((await getHealth()).ok).toBe(false);
  });

  it('reports network failures and non-JSON success bodies', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.reject(new TypeError('Failed to fetch'))),
    );
    const res = await getPrices('solana');
    expect(res).toEqual({
      ok: false,
      error: { status: null, message: 'Network error: Failed to fetch' },
    });
    stubFetch({ '/api/prices': () => new Response('nope', { status: 200 }) });
    const res2 = await getPrices('solana');
    expect(res2.ok).toBe(false);
    if (!res2.ok) expect(res2.error.message).toMatch(/Non-JSON response/);
  });

  it('extracts messages from the supported error shapes', () => {
    expect(errorMessageFrom({ error: 'plain' })).toBe('plain');
    expect(errorMessageFrom({ error: { code: 'x', message: 'y' } })).toBe('x: y');
    expect(errorMessageFrom({ error: { code: 'x' } })).toBe('x');
    expect(errorMessageFrom({ message: 'm' })).toBe('m');
    expect(errorMessageFrom(null)).toBeNull();
    expect(errorMessageFrom({})).toBeNull();
  });
});

describe('parseMineResult', () => {
  it('reads patterns, refusal, trials and usage from a rich response', () => {
    const r = parseMineResult({
      patterns: [PATTERN, CANDIDATE_PATTERN, { bogus: true }],
      refusal: 'The model declined.',
      trialsEvaluated: 17,
      usage: { inputTokens: 1200, outputTokens: 300, costUsd: 0.0123 },
      model: 'claude-opus-5-5',
    });
    expect(r.patterns.map((p) => p.rule.id)).toEqual(['rule-abc', 'rule-def']);
    expect(r.refusal).toBe('The model declined.');
    expect(r.trialsEvaluated).toBe(17);
    expect(r.usage).toEqual({ inputTokens: 1200, outputTokens: 300, costUsd: 0.0123 });
    expect(r.model).toBe('claude-opus-5-5');
  });

  it('accepts snake_case usage, boolean refusal, stop_reason and a bare array', () => {
    const r = parseMineResult({
      rules: [PATTERN],
      refused: true,
      usage: { input_tokens: 10, output_tokens: 5 },
      cost: { usd: 0.5 },
      source: { model: 'claude-haiku-5-5' },
    });
    expect(r.patterns).toHaveLength(1);
    expect(r.refusal).not.toBeNull();
    expect(r.usage).toEqual({ inputTokens: 10, outputTokens: 5, costUsd: 0.5 });
    expect(r.model).toBe('claude-haiku-5-5');
    expect(parseMineResult({ stop_reason: 'refusal' }).refusal).not.toBeNull();
    expect(parseMineResult([PATTERN]).patterns).toHaveLength(1);
    expect(parseMineResult('junk')).toEqual({
      patterns: [],
      refusal: null,
      trialsEvaluated: null,
      usage: null,
      model: null,
    });
  });

  it('posts the model when given and nothing otherwise', async () => {
    const { calls } = stubFetch({ '/api/patterns/mine': { patterns: [], trialsEvaluated: 0 } });
    const res = await postMine('solana', 'claude-sonnet-5-5');
    expect(res.ok).toBe(true);
    expect(calls[0]).toEqual({
      url: '/api/patterns/mine?chain=solana',
      method: 'POST',
      body: { model: 'claude-sonnet-5-5' },
    });
    await postMine('solana');
    expect(calls[1]?.body).toEqual({});
    expect(PAPER_STATE.chain).toBe('solana');
  });
});
