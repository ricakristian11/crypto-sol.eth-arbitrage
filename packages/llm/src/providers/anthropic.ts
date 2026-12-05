import Anthropic from '@anthropic-ai/sdk';
import type { CostMeter } from '../cost.js';
import { estimateCostUsd, usageFromResponse, zeroUsage } from '../cost.js';
import {
  InvalidOutputError,
  LlmError,
  ProviderError,
  TruncatedOutputError,
  type ProviderErrorKind,
} from '../errors.js';
import {
  CONSERVATIVE_PRICING,
  findPricing,
  type ModelId,
  type ModelInfo,
  type ModelPricing,
} from '../models.js';
import { SYSTEM_PROMPT, buildUserMessage } from '../prompt.js';
import {
  LLM_OUTPUT_JSON_SCHEMA,
  LlmEnvelopeSchema,
  describeIssues,
  validateProposals,
  type LlmEnvelope,
} from '../schema.js';
import {
  noopLogger,
  type Effort,
  type Logger,
  type MiningProvider,
  type TokenUsage,
} from '../types.js';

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
  /**
   * Parses the envelope only (`{ patterns: unknown[], notes }`); patterns are validated one by one by
   * `validateProposals`. Returns null instead of throwing, so the caller can inspect `stop_reason` first.
   */
  parse(content: string): LlmEnvelope | null;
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

/**
 * One entry of `usage.iterations` (`BetaMessageIterationUsage`, `BetaFallbackMessageIterationUsage`, ...
 * are assignable): the tokens of one attempt and the model that ran it.
 */
export interface IterationUsageLike {
  type: string;
  /** Absent on entry types that carry no model; null when the API does not name one. */
  model?: string | null;
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens: number | null;
  cache_creation_input_tokens: number | null;
}

export interface UsageLike {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens: number | null;
  cache_creation_input_tokens: number | null;
  iterations: readonly IterationUsageLike[] | null;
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
  parsed_output: LlmEnvelope | null;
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

/** `lastError()` of the output format when the text is not JSON at all. */
export const NOT_JSON_DETAIL = 'output is not valid JSON';

/**
 * The structured-outputs format: `LLM_OUTPUT_JSON_SCHEMA` (with its enums) plus a `parse` that never
 * throws. The SDK's own `parse()` would raise on the truncated JSON of a `max_tokens` response (or a
 * refusal's partial text) before the caller can read `stop_reason`; here `parsed_output` is simply null
 * in those cases. Only the envelope is parsed, so one invalid pattern cannot void a paid response.
 *
 * `lastError()` says why from a fixed vocabulary (`NOT_JSON_DETAIL`, or schema paths with issue labels).
 * It never carries the parser's or zod's own message: those quote the input, i.e. model text, and the
 * detail ends up in an HTTP 502 body and in error logs (docs/SECURITY.md 3.6).
 */
export function createOutputFormat(): MineOutputFormat & { lastError(): string | null } {
  let lastError: string | null = null;
  return {
    type: 'json_schema',
    schema: LLM_OUTPUT_JSON_SCHEMA,
    parse: (content) => {
      let json: unknown;
      try {
        json = JSON.parse(content);
      } catch {
        lastError = NOT_JSON_DETAIL;
        return null;
      }
      const parsed = LlmEnvelopeSchema.safeParse(json);
      if (!parsed.success) {
        lastError = describeIssues(parsed.error.issues).slice(0, MAX_DETAIL_CHARS);
        return null;
      }
      lastError = null;
      return parsed.data;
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

interface ApiErrorFields {
  status: number | undefined;
  type: string | null;
  requestId: string | null;
  body: unknown;
}

/** Reads the safe fields of an `APIError` (narrowed by `instanceof`, whose type args are `any`). */
function apiErrorFields(error: unknown): ApiErrorFields | null {
  if (!(error instanceof Anthropic.APIError)) return null;
  const status: unknown = error.status;
  const type: unknown = error.type;
  const requestId: unknown = error.requestID;
  const body: unknown = error.error;
  return {
    status: typeof status === 'number' ? status : undefined,
    type: typeof type === 'string' ? type : null,
    requestId: typeof requestId === 'string' ? requestId : null,
    body,
  };
}

function describeApiError(fields: ApiErrorFields): string {
  const msg = bodyMessage(fields.body);
  const type = fields.type;
  const detail = msg === null ? (type ?? 'no error body') : type === null ? msg : `${type}: ${msg}`;
  return redactSecrets(detail).slice(0, MAX_DETAIL_CHARS);
}

/** SDK errors → `ProviderError`, most specific first. Headers and request bodies are never copied. */
export function mapSdkError(error: unknown): LlmError {
  if (error instanceof LlmError) return error;
  const fields = apiErrorFields(error);
  if (fields !== null) {
    if (error instanceof Anthropic.AuthenticationError) {
      return providerError('authentication', fields, false);
    }
    if (error instanceof Anthropic.RateLimitError) {
      return providerError('rate_limit', fields, true);
    }
    if (error instanceof Anthropic.BadRequestError) {
      return providerError('bad_request', fields, false);
    }
    if (error instanceof Anthropic.APIConnectionError) {
      const message: unknown = error.message;
      return new ProviderError({
        kind: 'connection',
        detail: redactSecrets(typeof message === 'string' ? message : 'connection error').slice(
          0,
          MAX_DETAIL_CHARS,
        ),
        retryable: true,
      });
    }
    return providerError('api', fields, fields.status !== undefined && fields.status >= 500);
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
  fields: ApiErrorFields,
  retryable: boolean,
): ProviderError {
  return new ProviderError({
    kind,
    detail: describeApiError(fields),
    status: fields.status,
    requestId: fields.requestId,
    apiErrorType: fields.type,
    retryable,
  });
}

export function approxTokens(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

function hasFallbackIteration(usage: UsageLike): boolean {
  return (usage.iterations ?? []).some((it) => it.type === 'fallback_message');
}

export interface BilledUsage {
  /** Tokens summed over every attempt. */
  usage: TokenUsage;
  costUsd: number;
  /** Models that ran an attempt but have no price row; charged at `CONSERVATIVE_PRICING`. */
  unpriced: string[];
}

/**
 * What a response cost. With server-side fallbacks the top-level `usage` covers only the attempt that
 * produced the returned message, so `usage.iterations` is the source of truth: every entry is priced at
 * the rates of the model that ran it (a declined attempt at the requested model's, the fallback attempt
 * at the fallback model's). Attempts declined before any output are counted too, which keeps the meter
 * an upper bound. Without iterations the top-level usage is priced at the response's model.
 */
export function billedUsage(response: MineResponse, requested: ModelInfo): BilledUsage {
  const unpriced: string[] = [];
  const pricingOf = (id: string): ModelPricing => {
    const known = id === requested.id ? requested : findPricing(id);
    if (known !== undefined) return known;
    if (!unpriced.includes(id)) unpriced.push(id);
    return CONSERVATIVE_PRICING;
  };
  const attempts: { usage: TokenUsage; model: string }[] =
    response.usage.iterations === null || response.usage.iterations.length === 0
      ? [{ usage: usageFromResponse(response.usage), model: response.model }]
      : response.usage.iterations.map((entry) => ({
          usage: usageFromResponse(entry),
          model: entry.model ?? (entry.type === 'fallback_message' ? response.model : requested.id),
        }));
  const usage = zeroUsage();
  let costUsd = 0;
  for (const attempt of attempts) {
    usage.inputTokens += attempt.usage.inputTokens;
    usage.outputTokens += attempt.usage.outputTokens;
    usage.cacheReadInputTokens += attempt.usage.cacheReadInputTokens;
    usage.cacheCreationInputTokens += attempt.usage.cacheCreationInputTokens;
    costUsd += estimateCostUsd(attempt.usage, pricingOf(attempt.model));
  }
  return { usage, costUsd, unpriced };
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
      const billed = billedUsage(response, model);
      const usage = billed.usage;
      const costUsd = meter.recordUsd(billed.costUsd);
      for (const unpriced of billed.unpriced) {
        logger.warn(
          { model: unpriced, requestedModel: model.id },
          'no price row for a model that served the request; metered at the highest known rates',
        );
      }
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
      const { rules, rejected } = validateProposals(response.parsed_output, request.digest.chain);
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
