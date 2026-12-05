import type { Chain } from '@arb/core';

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

/**
 * An exchange refused a subscription request (Kraken `success: false`, Coinbase `type: "error"`).
 * `chain` is set when the refusal names one symbol; without it the whole connection is affected.
 */
export class FeedSubscriptionError extends FeedError {
  constructor(
    message: string,
    readonly chain?: Chain,
  ) {
    super(message);
  }
}

/** Invalid feeds configuration (bad URL, forbidden combination for the environment, ...). */
export class FeedConfigError extends FeedError {}

/** A boot-time invariant failed (pool missing, coin order mismatch, fee tier disabled). */
export class FeedBootError extends FeedError {}

/**
 * Longest text `errorMessage` returns. Provider errors (viem, the Anthropic SDK) are multi-line and
 * embed request bodies; a feed status message or a log line needs the first few hundred characters.
 */
export const MAX_ERROR_MESSAGE_CHARS = 400;

const URL_PATTERN = /\b(?:https?|wss?):\/\/[^\s'"<>)\]]+/gi;

/**
 * Replaces every URL in `text` by its scheme and host. Userinfo, path, query and fragment are
 * dropped because RPC provider keys usually live there (`https://<provider>/v2/<KEY>`), and viem
 * puts the full request URL into every transport error (SECURITY.md §1.1, §3.9). Error text reaches
 * `FeedStatus.message` (public `/api/health`, the `feed_status` WebSocket event, the dashboard) and
 * the logs, so the key must never travel with it.
 */
export function redactUrls(text: string): string {
  return text.replace(URL_PATTERN, (match) => {
    try {
      const url = new URL(match);
      return `${url.protocol}//${url.host}`;
    } catch {
      return `${match.slice(0, match.indexOf(':'))}://[redacted]`;
    }
  });
}

/**
 * Message of an error as it may be logged, broadcast or shown: URLs reduced to scheme + host,
 * whitespace collapsed to one line, length capped at `MAX_ERROR_MESSAGE_CHARS`.
 */
export function errorMessage(error: unknown): string {
  const raw =
    error instanceof Error ? error.message : typeof error === 'string' ? error : 'unknown error';
  const text = redactUrls(raw).replace(/\s+/g, ' ').trim();
  return text.length > MAX_ERROR_MESSAGE_CHARS
    ? `${text.slice(0, MAX_ERROR_MESSAGE_CHARS)}…`
    : text;
}
