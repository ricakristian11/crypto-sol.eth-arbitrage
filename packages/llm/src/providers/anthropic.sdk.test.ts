/**
 * The provider against the real SDK client with an injected `fetch` (no network): what actually goes
 * over the wire for a streamed mining request, and that the SDK's stream accumulation plus our output
 * format produce the response the provider reads. The fake client used elsewhere cannot show either.
 */
import Anthropic from '@anthropic-ai/sdk';
import { describe, expect, it } from 'vitest';
import { output, pattern } from '../__fixtures__/anthropic.js';
import { fixtureDigest } from '../__fixtures__/digest.js';
import { createCostMeter } from '../cost.js';
import { ProviderError } from '../errors.js';
import { getModel } from '../models.js';
import { LLM_OUTPUT_JSON_SCHEMA } from '../schema.js';
import { MAX_OUTPUT_TOKENS, createAnthropicProvider } from './anthropic.js';

const FAKE_KEY = 'sk-ant-api03-not-a-real-key';
const digest = fixtureDigest();

interface SeenRequest {
  url: string;
  headers: Headers;
  body: Record<string, unknown>;
}

function sse(events: object[]): Response {
  const text = events
    .map(
      (event) =>
        `event: ${String((event as { type: string }).type)}\ndata: ${JSON.stringify(event)}\n\n`,
    )
    .join('');
  return new Response(text, {
    status: 200,
    headers: { 'content-type': 'text/event-stream', 'request-id': 'req_stream_1' },
  });
}

/** The SSE events of one streamed message whose text arrives in two deltas. */
function messageEvents(spec: {
  model: string;
  text: string;
  stopReason: string;
  finalUsage: Record<string, unknown>;
}): object[] {
  const half = Math.floor(spec.text.length / 2);
  return [
    {
      type: 'message_start',
      message: {
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        model: spec.model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: {
          input_tokens: 2500,
          output_tokens: 1,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
        },
      },
    },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'text_delta', text: spec.text.slice(0, half) },
    },
    {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'text_delta', text: spec.text.slice(half) },
    },
    { type: 'content_block_stop', index: 0 },
    {
      type: 'message_delta',
      delta: { stop_reason: spec.stopReason, stop_sequence: null },
      usage: spec.finalUsage,
    },
    { type: 'message_stop' },
  ];
}

function setup(respond: (request: SeenRequest, call: number) => Response): {
  provider: ReturnType<typeof createAnthropicProvider>;
  seen: SeenRequest[];
  meter: ReturnType<typeof createCostMeter>;
} {
  const seen: SeenRequest[] = [];
  const fetchStub: typeof fetch = (input, init) => {
    const request: SeenRequest = {
      url: typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
      headers: new Headers(init?.headers),
      body: JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<
        string,
        unknown
      >,
    };
    seen.push(request);
    return Promise.resolve(respond(request, seen.length));
  };
  const client = new Anthropic({ apiKey: FAKE_KEY, fetch: fetchStub, maxRetries: 0 });
  const meter = createCostMeter({ dailyBudgetUsd: 5, clock: () => Date.UTC(2026, 10, 30, 12) });
  return { provider: createAnthropicProvider({ client, costMeter: meter }), seen, meter };
}

describe('anthropic provider with the real SDK client (injected fetch)', () => {
  it('sends one streamed request with the enum schema and reads the accumulated message', async () => {
    const { provider, seen, meter } = setup(() =>
      sse(
        messageEvents({
          model: 'claude-opus-4-8',
          text: JSON.stringify(output([pattern()], 'served by the fallback model')),
          stopReason: 'end_turn',
          finalUsage: {
            input_tokens: 3000,
            output_tokens: 6000,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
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
      ),
    );
    const result = await provider.mine({
      model: getModel('claude-opus-5-5'),
      digest,
      effort: 'medium',
    });

    expect(seen).toHaveLength(1);
    const request = seen[0];
    expect(request?.url).toMatch(/\/v1\/messages(\?beta=true)?$/);
    expect(request?.headers.get('anthropic-beta')).toContain('server-side-fallback-2026-07-01');
    expect(Object.keys(request?.body ?? {}).sort()).toEqual([
      'fallbacks',
      'max_tokens',
      'messages',
      'model',
      'output_config',
      'stream',
      'system',
    ]);
    expect(request?.body).toMatchObject({
      model: 'claude-opus-5-5',
      max_tokens: MAX_OUTPUT_TOKENS,
      stream: true,
      fallbacks: 'default',
      // the parser function stays local; only the schema (with its enums) is sent
      output_config: {
        effort: 'medium',
        format: { type: 'json_schema', schema: LLM_OUTPUT_JSON_SCHEMA },
      },
    });

    expect(result.rules.map((r) => r.name)).toEqual(['Raydium to Orca wide spread']);
    expect(result.notes).toBe('served by the fallback model');
    expect(result.model).toBe('claude-opus-4-8');
    expect(result.servedByFallback).toBe(true);
    // usage.iterations from the final message_delta: 0.092 (declined opus 5.5) + 0.165 (opus 4.8)
    expect(result.costUsd).toBeCloseTo(0.257, 10);
    expect(meter.spentToday()).toBeCloseTo(0.257, 10);
  });

  it('checks stop_reason on a streamed refusal before any content is read', async () => {
    const { provider } = setup(() =>
      sse(
        messageEvents({
          model: 'claude-haiku-5-5',
          text: '{"patterns": [',
          stopReason: 'refusal',
          finalUsage: { output_tokens: 12 },
        }),
      ),
    );
    const result = await provider.mine({
      model: getModel('claude-haiku-5-5'),
      digest,
      effort: 'low',
    });
    expect(result.refused).toEqual({ category: null, explanation: null });
    expect(result.rules).toEqual([]);
    // no iterations in the stream: top-level usage, 2500 * $0.10 + 12 * $0.50 per MTok
    expect(result.costUsd).toBeCloseTo(0.000256, 10);
  });

  it('maps an HTTP error received before the stream opens and meters nothing', async () => {
    const { provider, seen, meter } = setup(
      () =>
        new Response(
          JSON.stringify({
            type: 'error',
            error: { type: 'rate_limit_error', message: 'slow down' },
          }),
          { status: 429, headers: { 'content-type': 'application/json', 'request-id': 'req_9' } },
        ),
    );
    const error = await provider
      .mine({ model: getModel('claude-sonnet-5-5'), digest, effort: 'high' })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ProviderError);
    expect(error).toMatchObject({ kind: 'rate_limit', status: 429, requestId: 'req_9' });
    expect((error as ProviderError).message).not.toContain(FAKE_KEY);
    expect(seen).toHaveLength(1);
    expect(meter.spentToday()).toBe(0);
  });
});
