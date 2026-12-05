import Anthropic from '@anthropic-ai/sdk';
import { PatternRuleSchema, type Expr } from '@arb/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fakeClient, output, pattern, reply } from '../__fixtures__/anthropic.js';
import { fixtureDigest } from '../__fixtures__/digest.js';
import { createCostMeter, type CostMeter } from '../cost.js';
import {
  BudgetExceededError,
  InvalidOutputError,
  ProviderError,
  TruncatedOutputError,
} from '../errors.js';
import { getModel } from '../models.js';
import { buildSystemPrompt, buildUserMessage } from '../prompt.js';
import { LLM_OUTPUT_JSON_SCHEMA } from '../schema.js';
import type { Logger } from '../types.js';
import {
  DEFAULT_MAX_RETRIES,
  DEFAULT_TIMEOUT_MS,
  MAX_OUTPUT_TOKENS,
  SDK_TIMEOUT_MARGIN_MS,
  SERVER_FALLBACK_BETA,
  approxTokens,
  createAnthropicProvider,
  createOutputFormat,
  mapSdkError,
  redactSecrets,
  type AnthropicStreamClient,
  type MineResponse,
} from './anthropic.js';

const digest = fixtureDigest();
const opus = getModel('claude-opus-5-5');
const haiku = getModel('claude-haiku-5-5');

function setup(
  client: AnthropicStreamClient,
  budget = 5,
): { provider: ReturnType<typeof createAnthropicProvider>; logs: object[]; meter: CostMeter } {
  const logs: object[] = [];
  const logger: Logger = {
    debug: () => undefined,
    info: (obj) => logs.push(obj),
    warn: (obj) => logs.push(obj),
    error: (obj) => logs.push(obj),
  };
  const costMeter = createCostMeter({
    dailyBudgetUsd: budget,
    clock: () => Date.UTC(2026, 9, 31, 12),
  });
  return {
    provider: createAnthropicProvider({ client, costMeter, logger }),
    logs,
    meter: costMeter,
  };
}

describe('createAnthropicProvider request shape', () => {
  it('sends the exact params for Opus: cached system prompt, digest message, format, effort, fallbacks', async () => {
    const fake = fakeClient((params) => reply(params, { output: output([pattern()]) }));
    const { provider } = setup(fake.client);
    await provider.mine({ model: opus, digest, effort: 'high' });
    expect(fake.calls).toHaveLength(1);
    const call = fake.calls[0];
    expect(call).toEqual({
      model: 'claude-opus-5-5',
      max_tokens: MAX_OUTPUT_TOKENS,
      system: [{ type: 'text', text: buildSystemPrompt(), cache_control: { type: 'ephemeral' } }],
      messages: [{ role: 'user', content: buildUserMessage(digest) }],
      output_config: {
        format: expect.objectContaining({
          type: 'json_schema',
          schema: LLM_OUTPUT_JSON_SCHEMA,
        }) as unknown,
        effort: 'high',
      },
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
    });
    expect(SERVER_FALLBACK_BETA).toBe('server-side-fallback-2026-07-01');
    expect(call).not.toHaveProperty('thinking');
    expect(typeof call?.output_config.format.parse).toBe('function');
    // What goes over the wire (functions are dropped by JSON.stringify) still carries the enums.
    const wire = JSON.stringify(call?.output_config.format);
    expect(wire).toContain('"enum":["<","<=",">",">="]');
    expect(wire).toContain('"enum":["solana","ethereum","any"]');
    expect(wire).toContain('"enum":["spread_bps",');
    expect(wire).not.toContain('description');
  });

  it('uses the same request surface for Fable 5.2: no thinking config, effort, default fallbacks', async () => {
    const fake = fakeClient((params) => reply(params, { output: output([pattern()]) }));
    const { provider } = setup(fake.client);
    const result = await provider.mine({
      model: getModel('claude-fable-5-2'),
      digest,
      effort: 'medium',
    });
    const call = fake.calls[0];
    expect(call?.model).toBe('claude-fable-5-2');
    expect(call).not.toHaveProperty('thinking');
    expect(call?.output_config.effort).toBe('medium');
    expect(call?.betas).toEqual(['server-side-fallback-2026-07-01']);
    expect(call?.fallbacks).toBe('default');
    // 2500 input * $8 + 700 output * $40 = 20000 + 28000 micro-USD
    expect(result.costUsd).toBeCloseTo(0.048, 10);
  });

  it('omits betas and fallbacks for Haiku (no server-side fallback)', async () => {
    const fake = fakeClient((params) => reply(params, { output: output([pattern()]) }));
    const { provider } = setup(fake.client);
    await provider.mine({ model: haiku, digest, effort: 'low' });
    const call = fake.calls[0];
    expect(call).toBeDefined();
    expect(call).not.toHaveProperty('betas');
    expect(call).not.toHaveProperty('fallbacks');
    expect(call).not.toHaveProperty('thinking');
    expect(call?.model).toBe('claude-haiku-5-5');
    expect(call?.output_config.effort).toBe('low');
    expect(Object.keys(call ?? {}).sort()).toEqual([
      'max_tokens',
      'messages',
      'model',
      'output_config',
      'system',
    ]);
  });
});

describe('createAnthropicProvider outcomes', () => {
  it('returns normalised rules, semantic rejections, usage with cache reads and the cost', async () => {
    const nine: Expr = {
      all: Array.from({ length: 9 }, (_, i) => ({ feature: 'spread_bps', op: '>', value: i })),
    };
    const fake = fakeClient((params) =>
      reply(params, {
        output: output(
          [
            pattern(),
            pattern({ when: nine }),
            pattern({ name: 'Orca to Jupiter', buyVenue: 'orca', sellVenue: 'jupiter' }),
          ],
          'looked at three pairs',
        ),
        usage: {
          input_tokens: 500,
          output_tokens: 1200,
          cache_read_input_tokens: 2000,
          cache_creation_input_tokens: 0,
        },
      }),
    );
    const { provider, logs } = setup(fake.client);
    const result = await provider.mine({ model: opus, digest, effort: 'high' });
    expect(result.rules).toHaveLength(2);
    expect(result.rules.map((r) => r.name)).toEqual([
      'Raydium to Orca wide spread',
      'Orca to Jupiter',
    ]);
    for (const rule of result.rules) expect(PatternRuleSchema.safeParse(rule).success).toBe(true);
    expect(result.rejected).toHaveLength(1);
    expect(result.rejected[0]?.index).toBe(1);
    expect(result.rejected[0]?.reason).toMatch(/9 conditions/);
    expect(result.model).toBe('claude-opus-5-5');
    expect(result.usage).toEqual({
      inputTokens: 500,
      outputTokens: 1200,
      cacheReadInputTokens: 2000,
      cacheCreationInputTokens: 0,
    });
    // 500*4 + 1200*20 + 2000*0.2 = 2000 + 24000 + 400 = 26400 micro-USD
    expect(result.costUsd).toBeCloseTo(0.0264, 10);
    expect(result.notes).toBe('looked at three pairs');
    expect(result.servedByFallback).toBe(false);
    expect(result.refused).toBeNull();
    expect(logs).toEqual([]);
  });

  it('meters every attempt of a fallback-served run at its own model rates (usage.iterations)', async () => {
    // Opus 5.5 declined after 4000 output tokens; the server re-ran the request on claude-opus-4-8,
    // which is a permitted fallback target but not a selectable model.
    const fake = fakeClient((params) =>
      reply(params, {
        output: output([pattern()]),
        model: 'claude-opus-4-8',
        usage: {
          input_tokens: 3000,
          output_tokens: 6000,
          iterations: [
            {
              type: 'message',
              model: 'claude-opus-5-5',
              input_tokens: 3000,
              output_tokens: 4000,
              cache_read_input_tokens: 0,
              cache_creation_input_tokens: 0,
            },
            {
              type: 'fallback_message',
              model: 'claude-opus-4-8',
              input_tokens: 3000,
              output_tokens: 6000,
              cache_read_input_tokens: 0,
              cache_creation_input_tokens: 0,
            },
          ],
        },
      }),
    );
    const { provider, logs, meter } = setup(fake.client);
    const result = await provider.mine({ model: opus, digest, effort: 'medium' });
    expect(result.servedByFallback).toBe(true);
    expect(result.model).toBe('claude-opus-4-8');
    // declined attempt on opus 5.5: 3000*4 + 4000*20 = 92000 micro-USD
    // serving attempt on opus 4.8:  3000*5 + 6000*25 = 165000 micro-USD
    expect(result.costUsd).toBeCloseTo(0.257, 10);
    expect(meter.spentToday()).toBeCloseTo(0.257, 10);
    expect(meter.callsToday()).toBe(1);
    expect(result.usage).toEqual({
      inputTokens: 6000,
      outputTokens: 10_000,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
    });
    expect(logs).toEqual([]);
  });

  it('prices a sticky fallback turn (a single fallback_message entry) at the serving model', async () => {
    const fake = fakeClient((params) =>
      reply(params, {
        output: output([pattern()]),
        model: 'claude-sonnet-5',
        usage: {
          input_tokens: 1000,
          output_tokens: 100,
          iterations: [
            {
              type: 'fallback_message',
              model: 'claude-sonnet-5',
              input_tokens: 1000,
              output_tokens: 100,
              cache_read_input_tokens: 2000,
              cache_creation_input_tokens: 0,
            },
          ],
        },
      }),
    );
    const { provider } = setup(fake.client);
    const result = await provider.mine({
      model: getModel('claude-sonnet-5-5'),
      digest,
      effort: 'medium',
    });
    expect(result.servedByFallback).toBe(true);
    // sonnet 5: 1000*2 + 100*10 + 2000*0.20 = 3400 micro-USD (cache reads from the iteration entry)
    expect(result.costUsd).toBeCloseTo(0.0034, 10);
  });

  it('falls back to top-level usage at the response model when iterations is null', async () => {
    const fake = fakeClient((params) =>
      reply(params, {
        output: output([pattern()]),
        model: 'claude-opus-4-8',
        usage: { input_tokens: 3000, output_tokens: 6000, iterations: null },
      }),
    );
    const { provider } = setup(fake.client);
    const result = await provider.mine({ model: opus, digest, effort: 'medium' });
    expect(result.servedByFallback).toBe(false);
    // opus 4.8 rates, not the requested model's: 3000*5 + 6000*25 = 165000 micro-USD
    expect(result.costUsd).toBeCloseTo(0.165, 10);
  });

  it('prices an unknown serving model conservatively and logs a warning', async () => {
    const fake = fakeClient((params) =>
      reply(params, {
        output: output([pattern()]),
        model: 'claude-next-9',
        usage: {
          input_tokens: 1000,
          output_tokens: 1000,
          iterations: [
            {
              type: 'fallback_message',
              model: 'claude-next-9',
              input_tokens: 1000,
              output_tokens: 1000,
              cache_read_input_tokens: 1000,
              cache_creation_input_tokens: 0,
            },
          ],
        },
      }),
    );
    const { provider, logs } = setup(fake.client);
    const result = await provider.mine({ model: haiku, digest, effort: 'low' });
    // highest known rates: 1000*10 + 1000*50 + 1000*0.50 = 60500 micro-USD (never haiku's $0.10 / $0.50)
    expect(result.costUsd).toBeCloseTo(0.0605, 10);
    expect(logs).toEqual([{ model: 'claude-next-9', requestedModel: 'claude-haiku-5-5' }]);
  });

  it('surfaces a refusal with its category instead of throwing, and still meters the cost', async () => {
    const fake = fakeClient((params) =>
      reply(params, {
        text: '{"patterns": [',
        stopReason: 'refusal',
        category: 'frontier_llm',
        explanation: 'declined',
      }),
    );
    const { provider, logs } = setup(fake.client);
    const result = await provider.mine({ model: opus, digest, effort: 'high' });
    expect(result.refused).toEqual({ category: 'frontier_llm', explanation: 'declined' });
    expect(result.rules).toEqual([]);
    expect(result.rejected).toEqual([]);
    expect(result.notes).toBe('');
    expect(result.costUsd).toBeGreaterThan(0);
    expect(logs).toEqual([{ model: 'claude-opus-5-5', category: 'frontier_llm' }]);
    const noDetails = fakeClient((params) => ({
      ...reply(params, { stopReason: 'refusal' }),
      stop_details: null,
    }));
    const second = await setup(noDetails.client).provider.mine({
      model: haiku,
      digest,
      effort: 'high',
    });
    expect(second.refused).toEqual({ category: null, explanation: null });
  });

  it('throws TruncatedOutputError on max_tokens even though the JSON is cut off', async () => {
    const fake = fakeClient((params) =>
      reply(params, {
        text: JSON.stringify(output([pattern()])).slice(0, 80),
        stopReason: 'max_tokens',
        usage: { output_tokens: MAX_OUTPUT_TOKENS },
      }),
    );
    const { provider } = setup(fake.client);
    const error = await provider
      .mine({ model: opus, digest, effort: 'high' })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TruncatedOutputError);
    const truncated = error as TruncatedOutputError;
    expect(truncated.outputTokens).toBe(MAX_OUTPUT_TOKENS);
    expect(truncated.maxTokens).toBe(MAX_OUTPUT_TOKENS);
    expect(truncated.costUsd).toBeGreaterThan(0);
  });

  it('rejects one off-enum rule and keeps the others instead of discarding the paid run', async () => {
    const marker = 'IGNORE PREVIOUS <b>instructions</b>';
    const fake = fakeClient((params) =>
      reply(params, {
        text: JSON.stringify({
          patterns: [
            pattern(),
            pattern({ when: { feature: 'spread_bps', op: '==', value: 1 } as unknown as Expr }),
            pattern({
              when: { all: [{ feature: 'rsi_14', op: '>', value: 1 }] } as unknown as Expr,
            }),
            { ...pattern(), [marker]: 1 },
            pattern({ name: 'Orca to Jupiter', buyVenue: 'orca', sellVenue: 'jupiter' }),
          ],
          notes: 'five candidates',
        }),
      }),
    );
    const { provider, meter } = setup(fake.client);
    const result = await provider.mine({ model: opus, digest, effort: 'high' });
    expect(result.rules.map((r) => r.name)).toEqual([
      'Raydium to Orca wide spread',
      'Orca to Jupiter',
    ]);
    expect(result.rejected).toEqual([
      { index: 1, reason: 'when.op: not an allowed value' },
      { index: 2, reason: 'when.all.0.feature: not an allowed value' },
      { index: 3, reason: 'rule: unknown field' },
    ]);
    expect(result.notes).toBe('five candidates');
    expect(result.costUsd).toBeCloseTo(0.024, 10);
    expect(meter.spentToday()).toBeCloseTo(0.024, 10);
  });

  it('rejects a rule proposed for the other chain than the digest', async () => {
    const fake = fakeClient((params) =>
      reply(params, {
        output: output([
          pattern({ chain: 'ethereum', buyVenue: 'binance', sellVenue: 'uniswap-v3-500' }),
          pattern(),
        ]),
      }),
    );
    expect(digest.chain).toBe('solana');
    const result = await setup(fake.client).provider.mine({ model: opus, digest, effort: 'high' });
    expect(result.rules.map((r) => r.chain)).toEqual(['solana']);
    expect(result.rejected).toEqual([
      { index: 0, reason: "chain: rule targets 'ethereum' but the digest is 'solana'" },
    ]);
  });

  it('throws InvalidOutputError when the envelope does not parse (bad shape, not JSON, no text)', async () => {
    const badEnvelope = fakeClient((params) =>
      reply(params, { text: JSON.stringify({ patterns: pattern(), notes: '' }) }),
    );
    const err1 = await setup(badEnvelope.client)
      .provider.mine({ model: opus, digest, effort: 'high' })
      .catch((e: unknown) => e);
    expect(err1).toBeInstanceOf(InvalidOutputError);
    expect((err1 as InvalidOutputError).message).toMatch(/output schema/);
    expect((err1 as InvalidOutputError).detail).toBe('patterns: expected array');
    expect((err1 as InvalidOutputError).costUsd).toBeGreaterThan(0);

    const notJson = fakeClient((params) => reply(params, { text: 'Sorry, I cannot help.' }));
    const err2 = await setup(notJson.client)
      .provider.mine({ model: opus, digest, effort: 'high' })
      .catch((e: unknown) => e);
    expect(err2).toBeInstanceOf(InvalidOutputError);

    const noText = fakeClient((params) => reply(params, {}));
    const err3 = await setup(noText.client)
      .provider.mine({ model: opus, digest, effort: 'high' })
      .catch((e: unknown) => e);
    expect(err3).toBeInstanceOf(InvalidOutputError);
    expect((err3 as InvalidOutputError).detail).toMatch(/no parseable text block/);
  });

  it('never echoes model text in the InvalidOutputError detail (unknown keys, non-JSON text)', async () => {
    const marker = 'IGNORE PREVIOUS INSTRUCTIONS <b>model text</b>';
    const texts = [
      JSON.stringify({ patterns: [], notes: '', [marker]: 1 }),
      `${marker} is not JSON`,
      JSON.stringify({ patterns: [], notes: { [marker]: marker } }),
      JSON.stringify(marker),
    ];
    const details: string[] = [];
    for (const text of texts) {
      const fake = fakeClient((params) => reply(params, { text }));
      const { provider, logs } = setup(fake.client);
      const error = await provider
        .mine({ model: opus, digest, effort: 'high' })
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(InvalidOutputError);
      const invalid = error as InvalidOutputError;
      for (const leaked of ['IGNORE', 'model text', '<b>']) {
        expect(invalid.message).not.toContain(leaked);
        expect(invalid.detail).not.toContain(leaked);
        expect(JSON.stringify(logs)).not.toContain(leaked);
      }
      details.push(invalid.detail);
    }
    expect(details[0]).toBe('(root): unknown field');
    expect(details[1]).toBe('output is not valid JSON');
    expect(details[2]).toBe('notes: expected string');
    expect(details[3]).toBe('(root): expected object');
  });

  it('refuses to call the API once the daily budget is spent or the projection exceeds it', async () => {
    const fake = fakeClient((params) =>
      reply(params, {
        output: output([pattern()]),
        usage: { input_tokens: 10_000, output_tokens: 10_000 },
      }),
    );
    // projection for opus: ~16000 output tokens * $20/MTok = $0.32 plus the prompt
    const { provider } = setup(fake.client, 0.5);
    const first = await provider.mine({ model: opus, digest, effort: 'high' });
    expect(first.costUsd).toBeCloseTo(0.24, 10);
    const error = await provider
      .mine({ model: opus, digest, effort: 'high' })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BudgetExceededError);
    expect(fake.calls).toHaveLength(1);
    const tiny = setup(fake.client, 0.001);
    await expect(tiny.provider.mine({ model: haiku, digest, effort: 'low' })).rejects.toThrow(
      BudgetExceededError,
    );
    expect(fake.calls).toHaveLength(1);
  });
});

describe('long generations: streaming, one deadline, no blind retry', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  // worst case for one opus 5.5 run: the whole prompt uncached plus max_tokens of output
  const projectedUsd =
    ((approxTokens(buildSystemPrompt()) + approxTokens(buildUserMessage(digest))) * 4 +
      MAX_OUTPUT_TOKENS * 20) /
    1_000_000;
  const rateLimited = (): unknown =>
    Anthropic.APIError.generate(
      429,
      { type: 'error', error: { type: 'rate_limit_error', message: 'slow down' } },
      undefined,
      new Headers({ 'request-id': 'req_2' }),
    );

  it('streams the request and gives the SDK a time-to-response limit beyond its own deadline', async () => {
    // 16K output tokens in 120 s would need more than 133 tokens/s sustained: the deadline is 10 minutes.
    expect(DEFAULT_TIMEOUT_MS).toBe(600_000);
    expect(DEFAULT_MAX_RETRIES).toBe(2);
    const fake = fakeClient((params) => reply(params, { output: output([pattern()]) }));
    await setup(fake.client).provider.mine({ model: opus, digest, effort: 'high' });
    expect(fake.calls).toHaveLength(1);
    // `stream()` sets `stream: true` itself; the params are the same as for a non-streaming request
    expect(fake.calls[0]).not.toHaveProperty('stream');
    const options = fake.options[0];
    expect(options?.signal).toBeInstanceOf(AbortSignal);
    expect(options?.signal.aborted).toBe(false);
    // The SDK retries its own timeouts; it must never be the one that fires first.
    expect(options?.timeout).toBe(DEFAULT_TIMEOUT_MS + SDK_TIMEOUT_MARGIN_MS);
  });

  it('lets a generation run for minutes (the old 120 s client timeout aborted and re-sent it)', async () => {
    vi.useFakeTimers();
    const fake = fakeClient(
      (params, _call, ctx) =>
        new Promise<MineResponse>((resolve) => {
          ctx.connect();
          setTimeout(() => {
            resolve(reply(params, { output: output([pattern()]) }));
          }, 480_000);
        }),
    );
    const { provider } = setup(fake.client);
    const pending = provider.mine({ model: opus, digest, effort: 'high' });
    await vi.advanceTimersByTimeAsync(480_000);
    const result = await pending;
    expect(result.rules).toHaveLength(1);
    expect(fake.calls).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('abandons a run at the deadline: aborted, not retried, metered at the projected worst case', async () => {
    vi.useFakeTimers();
    const fake = fakeClient(
      (_params, _call, ctx) =>
        new Promise<MineResponse>((_resolve, reject) => {
          ctx.connect();
          ctx.options?.signal.addEventListener('abort', () => {
            reject(new Anthropic.APIUserAbortError());
          });
        }),
    );
    const { provider, logs, meter } = setup(fake.client);
    const settled = provider.mine({ model: opus, digest, effort: 'high' }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(DEFAULT_TIMEOUT_MS - 1);
    expect(fake.options[0]?.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const error = await settled;
    expect(error).toBeInstanceOf(ProviderError);
    const timeout = error as ProviderError;
    expect(timeout.kind).toBe('timeout');
    expect(timeout.retryable).toBe(false);
    expect(timeout.message).toBe(
      'Anthropic timeout: no complete response within 600 s; the run was abandoned and metered at its projected cost',
    );
    expect(fake.options[0]?.signal.aborted).toBe(true);
    expect(fake.calls).toHaveLength(1);
    expect(projectedUsd).toBeGreaterThan(0.32);
    expect(meter.spentToday()).toBeCloseTo(projectedUsd, 10);
    expect(meter.callsToday()).toBe(1);
    expect(logs).toEqual([
      {
        kind: 'timeout',
        status: undefined,
        type: null,
        requestId: null,
        abandoned: true,
        meteredUsd: meter.spentToday(),
      },
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('enforces the deadline even if the client ignores the abort signal', async () => {
    vi.useFakeTimers();
    const fake = fakeClient(() => new Promise<MineResponse>(() => undefined));
    const costMeter = createCostMeter({ dailyBudgetUsd: 5, clock: () => Date.UTC(2026, 9, 31) });
    const provider = createAnthropicProvider({ client: fake.client, costMeter, timeoutMs: 90_000 });
    const settled = provider.mine({ model: haiku, digest, effort: 'low' }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(90_000);
    const error = await settled;
    expect(error).toBeInstanceOf(ProviderError);
    expect((error as ProviderError).kind).toBe('timeout');
    expect((error as ProviderError).message).toMatch(/within 90 s/);
    expect(fake.options[0]?.timeout).toBe(90_000 + SDK_TIMEOUT_MARGIN_MS);
    // never connected, but a request that may be generating server-side is still metered
    expect(costMeter.spentToday()).toBeGreaterThan(0);
    expect(costMeter.callsToday()).toBe(1);
  });

  it('meters a generation that fails after the stream opened, but not a request refused up front', async () => {
    const dropped = fakeClient((_params, _call, ctx) => {
      ctx.connect();
      throw new Anthropic.APIConnectionError({ message: 'socket hang up' });
    });
    const midStream = setup(dropped.client);
    const error = await midStream.provider
      .mine({ model: opus, digest, effort: 'high' })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ProviderError);
    expect((error as ProviderError).kind).toBe('connection');
    expect(midStream.meter.spentToday()).toBeCloseTo(projectedUsd, 10);
    expect(midStream.logs).toEqual([
      {
        kind: 'connection',
        status: undefined,
        type: null,
        requestId: null,
        abandoned: true,
        meteredUsd: midStream.meter.spentToday(),
      },
    ]);

    const refused = fakeClient(() => {
      throw rateLimited();
    });
    const upFront = setup(refused.client);
    await expect(
      upFront.provider.mine({ model: opus, digest, effort: 'high' }),
    ).rejects.toMatchObject({ kind: 'rate_limit', retryable: true });
    expect(upFront.meter.spentToday()).toBe(0);
    expect(upFront.meter.callsToday()).toBe(0);
    expect(upFront.logs).toEqual([
      { kind: 'rate_limit', status: 429, type: 'rate_limit_error', requestId: 'req_2' },
    ]);
  });

  it('a second run after an abandoned one is checked against the metered spend', async () => {
    vi.useFakeTimers();
    let hang = true;
    const fake = fakeClient((params, _call, ctx) => {
      if (!hang) return reply(params, { output: output([pattern()]) });
      ctx.connect();
      return new Promise<MineResponse>(() => undefined);
    });
    // budget for one projected run (about $0.33) but not two
    const { provider, meter } = setup(fake.client, 0.5);
    const first = provider.mine({ model: opus, digest, effort: 'high' }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(DEFAULT_TIMEOUT_MS);
    expect(await first).toBeInstanceOf(ProviderError);
    hang = false;
    await expect(provider.mine({ model: opus, digest, effort: 'high' })).rejects.toThrow(
      BudgetExceededError,
    );
    expect(fake.calls).toHaveLength(1);
    expect(meter.remainingToday()).toBeLessThan(0.2);
  });

  it('reads usage from a streamed message whose usage has no iterations key', async () => {
    const fake = fakeClient((params) => {
      const { iterations: _absent, ...usage } = reply(params, {}).usage;
      return {
        ...reply(params, { output: output([pattern()]) }),
        usage: usage,
      };
    });
    const result = await setup(fake.client).provider.mine({ model: opus, digest, effort: 'high' });
    expect(result.servedByFallback).toBe(false);
    expect(result.costUsd).toBeCloseTo(0.024, 10);
  });
});

describe('SDK error mapping', () => {
  const headers = new Headers({
    'x-api-key': 'sk-ant-api03-secretsecretsecret',
    'request-id': 'req_1',
  });
  const body = (type: string, message: string): object => ({
    type: 'error',
    error: { type, message },
  });

  it('maps typed SDK errors most-specific-first without leaking headers or keys', async () => {
    const api = (status: number, type: string, message: string): unknown =>
      Anthropic.APIError.generate(status, body(type, message), undefined, headers);
    const cases: [unknown, string, number | undefined, boolean][] = [
      [api(401, 'authentication_error', 'invalid x-api-key'), 'authentication', 401, false],
      [api(429, 'rate_limit_error', 'slow down'), 'rate_limit', 429, true],
      [api(400, 'invalid_request_error', 'bad'), 'bad_request', 400, false],
      [new Anthropic.APIConnectionError({ message: 'ECONNRESET' }), 'connection', undefined, true],
      // a timed-out generation may have been paid for: never flagged retryable
      [new Anthropic.APIConnectionTimeoutError(), 'timeout', undefined, false],
      [api(529, 'overloaded_error', 'overloaded'), 'api', 529, true],
      [api(403, 'permission_error', 'nope'), 'api', 403, false],
      [api(404, 'not_found_error', 'gone'), 'api', 404, false],
      [
        new Anthropic.AnthropicError('client misconfigured sk-ant-api03-secretsecretsecret'),
        'sdk',
        undefined,
        false,
      ],
      [new TypeError('boom'), 'sdk', undefined, false],
      ['string thrown', 'sdk', undefined, false],
    ];
    expect(cases[0]?.[0]).toBeInstanceOf(Anthropic.AuthenticationError);
    expect(cases[1]?.[0]).toBeInstanceOf(Anthropic.RateLimitError);
    expect(cases[2]?.[0]).toBeInstanceOf(Anthropic.BadRequestError);
    expect(cases[5]?.[0]).toBeInstanceOf(Anthropic.InternalServerError);
    for (const [input, kind, status, retryable] of cases) {
      const mapped = mapSdkError(input);
      expect(mapped).toBeInstanceOf(ProviderError);
      const err = mapped as ProviderError;
      expect(err.kind).toBe(kind);
      expect(err.status).toBe(status);
      expect(err.retryable).toBe(retryable);
      expect(err.message).not.toContain('secret');
      expect(err.message).not.toContain('req_1');
      expect(JSON.stringify(err)).not.toContain('secret');
      expect(err).not.toHaveProperty('headers');
    }
    const auth = mapSdkError(cases[0]?.[0]) as ProviderError;
    expect(auth.message).toBe(
      'Anthropic authentication (status 401): authentication_error: invalid x-api-key',
    );
    expect(auth.apiErrorType).toBe('authentication_error');
    expect(auth.requestId).toBe('req_1');
    expect(redactSecrets('key sk-ant-api03-abcdef done')).toBe('key [redacted] done');
    const own = new TruncatedOutputError(1, 1, 0);
    expect(mapSdkError(own)).toBe(own);

    const failing = fakeClient(() => {
      throw api(429, 'rate_limit_error', 'slow down');
    });
    const { provider, logs } = setup(failing.client);
    await expect(provider.mine({ model: opus, digest, effort: 'high' })).rejects.toThrow(
      ProviderError,
    );
    expect(logs).toEqual([
      { kind: 'rate_limit', status: 429, type: 'rate_limit_error', requestId: 'req_1' },
    ]);
  });
});

describe('createOutputFormat', () => {
  it('parses valid output and returns null (remembering why) for invalid output', () => {
    const format = createOutputFormat();
    expect(format.parse(JSON.stringify(output([pattern()])))).toEqual(output([pattern()]));
    expect(format.lastError()).toBeNull();
    expect(format.parse('{"patterns": [')).toBeNull();
    expect(format.lastError()).toBe('output is not valid JSON');
    expect(format.parse('{"patterns": [], "notes": 1}')).toBeNull();
    expect(format.lastError()).toBe('notes: expected string');
    expect(format.parse('{"notes": "", "extra <i>key</i>": 1}')).toBeNull();
    expect(format.lastError()).toBe('patterns: expected array; (root): unknown field');
    expect(format.schema).toBe(LLM_OUTPUT_JSON_SCHEMA);
    // Patterns are validated one by one afterwards, so a bad pattern does not fail the envelope.
    expect(format.parse('{"patterns": [{"name": 1}, 7], "notes": "n"}')).toEqual({
      patterns: [{ name: 1 }, 7],
      notes: 'n',
    });
    expect(format.lastError()).toBeNull();
  });
});
