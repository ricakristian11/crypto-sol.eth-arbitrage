/** Base class for every error thrown by @arb/llm. */
export class LlmError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

export class MinerConfigError extends LlmError {}

export class MinerBusyError extends LlmError {
  constructor() {
    super('a mining run is already in flight');
  }
}

export class InvalidDigestError extends LlmError {}

export class UnknownModelError extends LlmError {
  readonly model: string;
  constructor(model: string) {
    super(`model '${model}' is not in the allow-list`);
    this.model = model;
  }
}

export class BudgetExceededError extends LlmError {
  readonly spentUsd: number;
  readonly budgetUsd: number;
  readonly projectedUsd: number;
  constructor(spentUsd: number, budgetUsd: number, projectedUsd: number) {
    super(
      `daily LLM budget exhausted: spent ${spentUsd.toFixed(4)} USD, projected ${projectedUsd.toFixed(4)} USD, budget ${budgetUsd.toFixed(2)} USD`,
    );
    this.spentUsd = spentUsd;
    this.budgetUsd = budgetUsd;
    this.projectedUsd = projectedUsd;
  }
}

/** `stop_reason === 'max_tokens'`: the response was cut off, so its JSON cannot be trusted. */
export class TruncatedOutputError extends LlmError {
  readonly outputTokens: number;
  readonly maxTokens: number;
  readonly costUsd: number;
  constructor(outputTokens: number, maxTokens: number, costUsd: number) {
    super(
      `model output truncated at max_tokens (${String(outputTokens)} of ${String(maxTokens)} output tokens)`,
    );
    this.outputTokens = outputTokens;
    this.maxTokens = maxTokens;
    this.costUsd = costUsd;
  }
}

/** The response carried no text that parses against the output schema. */
export class InvalidOutputError extends LlmError {
  readonly detail: string;
  readonly costUsd: number;
  constructor(detail: string, costUsd: number) {
    super(`model output did not match the output schema: ${detail}`);
    this.detail = detail;
    this.costUsd = costUsd;
  }
}

export const PROVIDER_ERROR_KINDS = [
  'authentication',
  'rate_limit',
  'bad_request',
  'timeout',
  'connection',
  'api',
  'sdk',
] as const;
export type ProviderErrorKind = (typeof PROVIDER_ERROR_KINDS)[number];

/** An Anthropic SDK error mapped to a safe, typed error (no key, no headers, no request body). */
export class ProviderError extends LlmError {
  readonly kind: ProviderErrorKind;
  readonly status: number | undefined;
  readonly requestId: string | null;
  /** The API's `error.type` (e.g. `rate_limit_error`), when the response carried one. */
  readonly apiErrorType: string | null;
  readonly retryable: boolean;
  constructor(input: {
    kind: ProviderErrorKind;
    detail: string;
    status?: number | undefined;
    requestId?: string | null | undefined;
    apiErrorType?: string | null | undefined;
    retryable?: boolean | undefined;
  }) {
    const where = input.status === undefined ? '' : ` (status ${String(input.status)})`;
    super(`Anthropic ${input.kind}${where}: ${input.detail}`);
    this.kind = input.kind;
    this.status = input.status;
    this.requestId = input.requestId ?? null;
    this.apiErrorType = input.apiErrorType ?? null;
    this.retryable = input.retryable ?? false;
  }
}
