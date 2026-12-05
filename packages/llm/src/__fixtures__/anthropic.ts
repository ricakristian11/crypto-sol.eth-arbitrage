import type Anthropic from '@anthropic-ai/sdk';
import type {
  AnthropicStreamClient,
  MineRequestOptions,
  MineRequestParams,
  MineResponse,
} from '../providers/anthropic.js';
import type { LlmOutput, LlmPattern } from '../schema.js';

export interface ReplySpec {
  /** Parsed through the request's own output format, like the SDK does. */
  output?: LlmOutput;
  /** Raw text instead of `output` (e.g. truncated JSON). */
  text?: string;
  stopReason?: Anthropic.Beta.BetaStopReason;
  category?: Anthropic.Beta.BetaRefusalStopDetails['category'];
  explanation?: string | null;
  model?: string;
  usage?: Partial<MineResponse['usage']>;
  /**
   * Adds a declined attempt on the requested model (same input, no output) before the returned message,
   * which then becomes the `fallback_message` entry of `usage.iterations`.
   */
  servedByFallback?: boolean;
}

const DEFAULT_USAGE = {
  input_tokens: 2500,
  output_tokens: 700,
  cache_read_input_tokens: 0,
  cache_creation_input_tokens: 0,
};

/** Builds the message the SDK's `beta.messages.stream(...).finalMessage()` would resolve to. */
export function reply(params: MineRequestParams, spec: ReplySpec = {}): MineResponse {
  const text = spec.text ?? (spec.output === undefined ? null : JSON.stringify(spec.output));
  const stopReason = spec.stopReason ?? 'end_turn';
  const model = spec.model ?? params.model;
  // Top-level usage covers the attempt that produced the returned message; `iterations` has every attempt.
  const top = { ...DEFAULT_USAGE, ...spec.usage };
  const served = {
    model,
    input_tokens: top.input_tokens,
    output_tokens: top.output_tokens,
    cache_read_input_tokens: top.cache_read_input_tokens ?? 0,
    cache_creation_input_tokens: top.cache_creation_input_tokens ?? 0,
  };
  const iterations: MineResponse['usage']['iterations'] = spec.servedByFallback
    ? [
        { ...served, type: 'message', model: params.model, output_tokens: 0 },
        { ...served, type: 'fallback_message' },
      ]
    : [{ ...served, type: 'message' }];
  return {
    model,
    stop_reason: stopReason,
    stop_details:
      stopReason === 'refusal'
        ? { category: spec.category ?? null, explanation: spec.explanation ?? null }
        : null,
    usage: {
      ...top,
      // An explicit `iterations: null` is kept (an API response without the per-attempt breakdown).
      iterations: spec.usage?.iterations === undefined ? iterations : spec.usage.iterations,
    },
    parsed_output: text === null ? null : params.output_config.format.parse(text),
  };
}

/** What a fake handler can do besides answering. */
export interface FakeCall {
  /** The request options the provider passed (abort signal, SDK timeout). */
  options: MineRequestOptions | undefined;
  /**
   * Marks the stream as connected (HTTP 200 received, generation running). Called automatically right
   * before a handler's response is delivered; call it yourself to fail or hang mid-generation.
   */
  connect(): void;
}

export interface FakeClient {
  client: AnthropicStreamClient;
  calls: MineRequestParams[];
  options: (MineRequestOptions | undefined)[];
}

/**
 * A plain object with `beta.messages.stream`; the handler receives the exact request params. A handler
 * that throws without calling `connect()` models a failure before the stream opened (HTTP 4xx/5xx).
 */
export function fakeClient(
  handler: (
    params: MineRequestParams,
    call: number,
    ctx: FakeCall,
  ) => MineResponse | Promise<MineResponse>,
): FakeClient {
  const calls: MineRequestParams[] = [];
  const optionsLog: (MineRequestOptions | undefined)[] = [];
  return {
    calls,
    options: optionsLog,
    client: {
      beta: {
        messages: {
          stream: (params, options) => {
            calls.push(params);
            optionsLog.push(options);
            const call = calls.length;
            const listeners: (() => void)[] = [];
            let connected = false;
            const connect = (): void => {
              if (connected) return;
              connected = true;
              for (const listener of listeners) listener();
            };
            return {
              on: (_event, listener) => {
                listeners.push(listener);
              },
              finalMessage: async () => {
                const response = await handler(params, call, { options, connect });
                connect();
                return response;
              },
            };
          },
        },
      },
    },
  };
}

export function pattern(overrides: Partial<LlmPattern> = {}): LlmPattern {
  return {
    name: 'Raydium to Orca wide spread',
    hypothesis: 'raydium->orca showed a 21.5 bps mean spread against a 15 bps hurdle',
    chain: 'solana',
    buyVenue: 'raydium',
    sellVenue: 'orca',
    when: {
      all: [
        { feature: 'spread_bps', op: '>=', value: 18 },
        { feature: 'quote_age_ms', op: '<=', value: 1500 },
      ],
    },
    minNetBps: 5,
    maxNotionalUsd: 1000,
    expectedEdgeBps: 4,
    confidence: 0.55,
    ...overrides,
  };
}

export function output(patterns: LlmPattern[], notes = 'two pairs cleared the hurdle'): LlmOutput {
  return { patterns, notes };
}
