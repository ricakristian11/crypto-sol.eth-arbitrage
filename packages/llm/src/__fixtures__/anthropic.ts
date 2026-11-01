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
  servedByFallback?: boolean;
}

/** Builds the response the SDK's `beta.messages.parse` would return for the given request. */
export function reply(params: MineRequestParams, spec: ReplySpec = {}): MineResponse {
  const text = spec.text ?? (spec.output === undefined ? null : JSON.stringify(spec.output));
  const stopReason = spec.stopReason ?? 'end_turn';
  const model = spec.model ?? params.model;
  const iterations: MineResponse['usage']['iterations'] = spec.servedByFallback
    ? [{ type: 'message' }, { type: 'fallback_message' }]
    : [{ type: 'message' }];
  return {
    model,
    stop_reason: stopReason,
    stop_details:
      stopReason === 'refusal'
        ? { category: spec.category ?? null, explanation: spec.explanation ?? null }
        : null,
    usage: {
      input_tokens: 2500,
      output_tokens: 700,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
      iterations,
      ...spec.usage,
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
