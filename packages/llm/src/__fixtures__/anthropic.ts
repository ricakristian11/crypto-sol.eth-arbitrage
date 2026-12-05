import type Anthropic from '@anthropic-ai/sdk';
import type {
  AnthropicParseClient,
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

/** Builds the response the SDK's `beta.messages.parse` would return for the given request. */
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

export interface FakeClient {
  client: AnthropicParseClient;
  calls: MineRequestParams[];
}

/** A plain object with `beta.messages.parse`; the handler receives the exact request params. */
export function fakeClient(
  handler: (params: MineRequestParams, call: number) => MineResponse | Promise<MineResponse>,
): FakeClient {
  const calls: MineRequestParams[] = [];
  return {
    calls,
    client: {
      beta: {
        messages: {
          parse: (params) => {
            calls.push(params);
            return Promise.resolve(handler(params, calls.length));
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
