import { FeedParseError } from '../errors.js';

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * JSON.parse that rejects prototype-pollution keys (SECURITY.md §3.8) and wraps syntax errors in a
 * typed FeedParseError. Used for every JSON parsed outside Fastify: WS frames, REST bodies, JSONL.
 */
export function safeJsonParse(text: string): unknown {
  try {
    return JSON.parse(text, (key: string, value: unknown) => {
      if (FORBIDDEN_KEYS.has(key) && typeof value === 'object' && value !== null) {
        throw new FeedParseError(`forbidden key '${key}' in JSON payload`);
      }
      return value;
    }) as unknown;
  } catch (error) {
    if (error instanceof FeedParseError) throw error;
    throw new FeedParseError('invalid JSON payload', { cause: error });
  }
}
