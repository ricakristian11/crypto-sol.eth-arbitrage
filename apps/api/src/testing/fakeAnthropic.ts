/**
 * Test harness for `LLM_PROVIDER=anthropic` without the network: the real `@arb/llm` module with a fake
 * Anthropic client injected into `createMiner`, so the real provider, cost meter and error classes run.
 */
import type { AnthropicStreamClient, MineRequestParams, MineResponse } from '@arb/llm';
import type { LlmLoader } from '../runtime/orchestrator.js';

/** A syntactically plausible key that must never appear in a response or a log. */
export const FAKE_ANTHROPIC_KEY = 'sk-ant-api03-test-key-never-sent';

export const ANTHROPIC_ENV: Readonly<Record<string, string>> = {
  LLM_PROVIDER: 'anthropic',
  ANTHROPIC_API_KEY: FAKE_ANTHROPIC_KEY,
};

export interface FakeMessageSpec {
  /** The text block of the message; parsed through the request's own output format. */
  text?: string;
  stopReason?: MineResponse['stop_reason'];
  stopDetails?: MineResponse['stop_details'];
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
}

/** The message `client.beta.messages.stream(params).finalMessage()` would resolve to. */
export function fakeMessage(params: MineRequestParams, spec: FakeMessageSpec = {}): MineResponse {
  const usage = {
    input_tokens: spec.inputTokens ?? 2500,
    output_tokens: spec.outputTokens ?? 700,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
  };
  const model = spec.model ?? params.model;
  return {
    model,
    stop_reason: spec.stopReason ?? 'end_turn',
    stop_details: spec.stopDetails ?? null,
    usage: { ...usage, iterations: [{ ...usage, type: 'message', model }] },
    parsed_output: spec.text === undefined ? null : params.output_config.format.parse(spec.text),
  };
}

export type FakeAnthropicHandler = (
  params: MineRequestParams,
  call: number,
) => MineResponse | Promise<MineResponse>;

export interface FakeAnthropic {
  client: AnthropicStreamClient;
  calls: MineRequestParams[];
}

/** A client whose stream connects and resolves to the handler's message; a throw fails the request. */
export function fakeAnthropic(handler: FakeAnthropicHandler): FakeAnthropic {
  const calls: MineRequestParams[] = [];
  return {
    calls,
    client: {
      beta: {
        messages: {
          stream: (params) => {
            calls.push(params);
            const call = calls.length;
            const listeners: (() => void)[] = [];
            return {
              on: (_event, listener) => {
                listeners.push(listener);
              },
              finalMessage: async () => {
                const message = await handler(params, call);
                for (const listener of listeners) listener();
                return message;
              },
            };
          },
        },
      },
    },
  };
}

/** A loader for the real package whose miners use `client` instead of building an SDK client. */
export function llmLoaderWithClient(client: AnthropicStreamClient): LlmLoader {
  return async () => {
    const llm = await import('@arb/llm');
    return {
      ...llm,
      createMiner: (config, deps) => llm.createMiner(config, { ...deps, client }),
    };
  };
}
