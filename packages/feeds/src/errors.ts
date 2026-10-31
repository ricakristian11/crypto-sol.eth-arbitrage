/** Base class for every error thrown by @arb/feeds (AGENTS.md: typed errors, never swallowed). */
export class FeedError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = new.target.name;
  }
}

/** A payload (WebSocket frame, REST body, account bytes, JSONL line) did not match its schema. */
export class FeedParseError extends FeedError {}

/** A URL was rejected by the outbound allow-list (SECURITY.md §3.1). */
export class FeedUrlError extends FeedError {}

/** Non-2xx HTTP response. `status` is kept so callers can react (Binance 451 → regional host). */
export class FeedHttpError extends FeedError {
  constructor(
    readonly status: number,
    readonly url: string,
    message = `HTTP ${String(status)} from ${url}`,
  ) {
    super(message);
  }
}

/** A request exceeded its timeout or its maximum body size. */
export class FeedTimeoutError extends FeedError {}

/** An operation was cancelled through an AbortSignal. */
export class FeedAbortError extends FeedError {
  constructor(message = 'aborted') {
    super(message);
  }
}

/** Invalid feeds configuration (bad URL, forbidden combination for the environment, ...). */
export class FeedConfigError extends FeedError {}

/** A boot-time invariant failed (pool missing, coin order mismatch, fee tier disabled). */
export class FeedBootError extends FeedError {}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === 'string' ? error : 'unknown error';
}
