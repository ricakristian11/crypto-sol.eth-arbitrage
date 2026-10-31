import Anthropic from '@anthropic-ai/sdk';
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import type { CostMeter } from '../cost.js';
import { usageFromResponse } from '../cost.js';
import {
  InvalidOutputError,
  LlmError,
  ProviderError,
  TruncatedOutputError,
  type ProviderErrorKind,
} from '../errors.js';
import { findModel, type ModelId, type ModelInfo } from '../models.js';
import { SYSTEM_PROMPT, buildUserMessage } from '../prompt.js';
import { LlmOutputSchema, validateProposals, type LlmOutput } from '../schema.js';
import { noopLogger, type Effort, type Logger, type MiningProvider } from '../types.js';

/** Sized for a handful of rules plus thinking; a constant, never derived from a request. */
export const MAX_OUTPUT_TOKENS = 16_000;
export const SERVER_FALLBACK_BETA = 'server-side-fallback-2026-07-01' as const;
export const DEFAULT_MAX_RETRIES = 2;
export const DEFAULT_TIMEOUT_MS = 120_000;
/** Rough chars-per-token used only for the pre-call budget projection. */
const CHARS_PER_TOKEN = 4;
const MAX_NOTES_CHARS = 2_000;
const MAX_DETAIL_CHARS = 300;

/** The output format sent with the request: the zod-derived JSON schema plus a parser. */
export interface MineOutputFormat {
  type: 'json_schema';
  schema: Record<string, unknown>;
  /** Returns null instead of throwing, so the caller can inspect `stop_reason` first. */
  parse(content: string): LlmOutput | null;
}

/** Exact request shape (`client.beta.messages.parse` params); tests assert it field by field. */
export interface MineRequestParams {
  model: ModelId;
  max_tokens: number;
  system: Anthropic.Beta.BetaTextBlockParam[];
  messages: Anthropic.Beta.BetaMessageParam[];
  output_config: { format: MineOutputFormat; effort: Effort };
  betas?: Anthropic.Beta.AnthropicBeta[];
  fallbacks?: Anthropic.Beta.BetaFallbacksParam;
}

export interface UsageLike {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens: number | null;
  cache_creation_input_tokens: number | null;
  iterations: readonly { type: string }[] | null;
}

/** The fields of `stop_details` the provider reads (`BetaRefusalStopDetails` is assignable). */
export interface RefusalDetails {
  category: string | null;
  explanation: string | null;
}

/** The subset of `ParsedBetaMessage` the provider reads; fake clients return exactly this. */
export interface MineResponse {
  model: string;
  stop_reason: Anthropic.Beta.BetaStopReason | null;
  stop_details: RefusalDetails | null;
  usage: UsageLike;
  parsed_output: LlmOutput | null;
}

/** What the provider needs from an Anthropic client; a real `Anthropic` instance satisfies it. */
export interface AnthropicParseClient {
  beta: {
    messages: {
      parse(params: MineRequestParams): Promise<MineResponse>;
    };
  };
}

export interface AnthropicProviderOptions {
  costMeter: CostMeter;
  /** Injected for tests; when omitted a real client is built from `apiKey` (or the environment). */
  client?: AnthropicParseClient;
  apiKey?: string;
  maxRetries?: number;
  timeoutMs?: number;
  logger?: Logger;
}

/**
 * `betaZodOutputFormat(LlmOutputSchema)` whose `parse` never throws: the SDK's `parse()` would otherwise
 * raise on the truncated JSON of a `max_tokens` response (or a refusal's partial text) before the
 * caller can read `stop_reason`. With this wrapper `parsed_output` is simply null in those cases.
 */
export function createOutputFormat(): MineOutputFormat & { lastError(): string | null } {
  const base = betaZodOutputFormat(LlmOutputSchema);
  let lastError: string | null = null;
  return {
    type: 'json_schema',
    schema: base.schema,
    parse: (content) => {
      try {
        const out = base.parse(content);
        lastError = null;
        return out;
      } catch (error) {
        lastError = redactSecrets(error instanceof Error ? error.message : String(error)).slice(
          0,
          MAX_DETAIL_CHARS,
        );
        return null;
      }
    },
    lastError: () => lastError,
  };
}

export function buildRequestParams(input: {
  model: ModelInfo;
  effort: Effort;
  systemPrompt: string;
  userMessage: string;
  format: MineOutputFormat;
}): MineRequestParams {
  const params: MineRequestParams = {
    model: input.model.id,
    max_tokens: MAX_OUTPUT_TOKENS,
    system: [{ type: 'text', text: input.systemPrompt, cache_control: { type: 'ephemeral' } }],
    messages: [{ role: 'user', content: input.userMessage }],
    output_config: { format: input.format, effort: input.effort },
  };
  if (input.model.supportsServerFallback) {
    params.betas = [SERVER_FALLBACK_BETA];
    params.fallbacks = 'default';
  }
  return params;
}

const KEY_PATTERN = /sk-ant-[A-Za-z0-9_-]{4,}/g;

/** Defence in depth: no message that leaves this module can carry an API key. */
export function redactSecrets(text: string): string {
  return text.replace(KEY_PATTERN, '[redacted]');
}

function bodyMessage(body: unknown): string | null {
  if (body === null || typeof body !== 'object') return null;
  const record = body as Record<string, unknown>;
  const nested = record.error;
  if (nested !== null && typeof nested === 'object') {
    const msg = (nested as Record<string, unknown>).message;
    if (typeof msg === 'string') return msg;
  }
  return typeof record.message === 'string' ? record.message : null;
}

function describeApiError(error: InstanceType<typeof Anthropic.APIError>): string {
  const type = error.type ?? 'api_error';
  const msg = bodyMessage(error.error);
  return redactSecrets(msg === null ? type : `${type}: ${msg}`).slice(0, MAX_DETAIL_CHARS);
}

/** SDK errors → `ProviderError`, most specific first. Headers and request bodies are never copied. */
export function mapSdkError(error: unknown): LlmError {
  if (error instanceof LlmError) return error;
  if (error instanceof Anthropic.AuthenticationError) {
    return providerError('authentication', error, false);
  }
  if (error instanceof Anthropic.RateLimitError) {
    return providerError('rate_limit', error, true);
  }
  if (error instanceof Anthropic.BadRequestError) {
    return providerError('bad_request', error, false);
  }
  if (error instanceof Anthropic.APIConnectionError) {
    return new ProviderError({
      kind: 'connection',
      detail: redactSecrets(error.message).slice(0, MAX_DETAIL_CHARS),
      retryable: true,
    });
  }
  if (error instanceof Anthropic.APIError) {
    const status = typeof error.status === 'number' ? error.status : undefined;
    return providerError('api', error, status !== undefined && status >= 500);
  }
  if (error instanceof Anthropic.AnthropicError) {
    return new ProviderError({
      kind: 'sdk',
      detail: redactSecrets(error.message).slice(0, MAX_DETAIL_CHARS),
    });
  }
  const name = error instanceof Error ? error.name : typeof error;
  return new ProviderError({ kind: 'sdk', detail: `unexpected ${name}` });
}

function providerError(
  kind: ProviderErrorKind,
  error: InstanceType<typeof Anthropic.APIError>,
  retryable: boolean,
): ProviderError {
  return new ProviderError({
    kind,
    detail: describeApiError(error),
    status: typeof error.status === 'number' ? error.status : undefined,
    requestId: error.requestID ?? null,
    apiErrorType: error.type,
    retryable,
  });
}

export function approxTokens(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

function hasFallbackIteration(usage: UsageLike): boolean {
  return (usage.iterations ?? []).some((it) => it.type === 'fallback_message');
}

export function createAnthropicProvider(options: AnthropicProviderOptions): MiningProvider {
  const logger = options.logger ?? noopLogger;
  const meter = options.costMeter;
  const client: AnthropicParseClient = options.client ?? createClient(options);

  return {
    name: 'anthropic',
    async mine(request) {
      const { model, effort } = request;
      const userMessage = buildUserMessage(request.digest);
      const projectedUsd = meter.estimate(
        {
          inputTokens: approxTokens(SYSTEM_PROMPT) + approxTokens(userMessage),
          outputTokens: MAX_OUTPUT_TOKENS,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
        },
        model,
      );
      meter.ensureBudget(projectedUsd);

      const format = createOutputFormat();
      const params = buildRequestParams({
        model,
        effort,
        systemPrompt: SYSTEM_PROMPT,
        userMessage,
        format,
      });

      let response: MineResponse;
      try {
        response = await client.beta.messages.parse(params);
      } catch (error) {
        const mapped = mapSdkError(error);
        if (mapped instanceof ProviderError) {
          logger.warn(
            {
              kind: mapped.kind,
              status: mapped.status,
              type: mapped.apiErrorType,
              requestId: mapped.requestId,
            },
            'anthropic request failed',
          );
        }
        throw mapped;
      }

      // Billed regardless of outcome, so record first.
      const usage = usageFromResponse(response.usage);
      const pricing = findModel(response.model) ?? model;
      const costUsd = meter.record(usage, pricing);
      const servedByFallback = hasFallbackIteration(response.usage);
      const base = { model: response.model, usage, costUsd, servedByFallback };

      if (response.stop_reason === 'refusal') {
        const refused = {
          category: response.stop_details?.category ?? null,
          explanation: response.stop_details?.explanation ?? null,
        };
        logger.warn({ model: response.model, category: refused.category }, 'model refused');
        return { ...base, rules: [], rejected: [], notes: '', refused };
      }
      if (response.stop_reason === 'max_tokens') {
        throw new TruncatedOutputError(usage.outputTokens, MAX_OUTPUT_TOKENS, costUsd);
      }
      if (response.parsed_output === null) {
        throw new InvalidOutputError(
          format.lastError() ??
            `no parseable text block (stop_reason ${String(response.stop_reason)})`,
          costUsd,
        );
      }
      const { rules, rejected } = validateProposals(response.parsed_output);
      return {
        ...base,
        rules,
        rejected,
        notes: response.parsed_output.notes.slice(0, MAX_NOTES_CHARS),
        refused: null,
      };
    },
  };
}

function createClient(options: AnthropicProviderOptions): AnthropicParseClient {
  try {
    return new Anthropic({
      apiKey: options.apiKey,
      maxRetries: options.maxRetries ?? DEFAULT_MAX_RETRIES,
      timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    });
  } catch (error) {
    throw mapSdkError(error);
  }
}
