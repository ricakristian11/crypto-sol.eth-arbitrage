import type { Chain } from '@arb/core';
import { z } from 'zod';
import { FeedHttpError, FeedParseError, errorMessage } from '../errors.js';
import { noopLogger, systemClock, type Clock, type Logger, type RandomFn } from '../types.js';
import { fetchJson, type FetchLike } from '../util/fetchJson.js';
import { safeJsonParse } from '../util/json.js';
import { toPositiveNumber } from '../util/numbers.js';
import { withRetry } from '../util/retry.js';
import { CexFeed, type CexFeedOptions, type CexProtocol, type CexTickEvent } from './common.js';

/**
 * Binance market-data host (no key). Combined stream, payload `{stream, data: {u, s, b, B, a, A}}`
 * with string prices. Server pings every 20 s (ws answers), 24 h connection limit → proactive
 * reconnect at 23 h, ≤ 5 client messages/s. binance.com answers HTTP 451 to US IPs: the feed probes
 * `GET /api/v3/ping` at startup and switches to Binance.US (same grammar) on 451 (ARCHITECTURE §4).
 */
export const BINANCE_STREAMS = 'solusdt@bookTicker/ethusdt@bookTicker';
export const BINANCE_STREAM_URL = `wss://data-stream.binance.vision/stream?streams=${BINANCE_STREAMS}`;
export const BINANCE_US_STREAM_URL = `wss://stream.binance.us:9443/stream?streams=${BINANCE_STREAMS}`;
export const BINANCE_PING_URL = 'https://data-api.binance.vision/api/v3/ping';
export const BINANCE_HOSTS = [
  'data-stream.binance.vision',
  'data-api.binance.vision',
  'stream.binance.us',
] as const;
export const BINANCE_MAX_CONNECTION_AGE_MS = 23 * 60 * 60 * 1000;
export const BINANCE_MAX_OUTBOUND_PER_SEC = 5;
export const BINANCE_PROBE_TIMEOUT_MS = 5_000;

/** Symbol → chain (SECURITY §3.8: a Map keyed by the external string, matched with `===`). */
export const BINANCE_SYMBOLS: ReadonlyMap<string, Chain> = new Map<string, Chain>([
  ['SOLUSDT', 'solana'],
  ['ETHUSDT', 'ethereum'],
  ['SOLUSD', 'solana'],
  ['ETHUSD', 'ethereum'],
]);

const BookTickerSchema = z.object({
  stream: z.string(),
  data: z.object({
    u: z.number().int().nonnegative(),
    s: z.string(),
    b: z.string(),
    B: z.string(),
    a: z.string(),
    A: z.string(),
  }),
});

/** Subscription acknowledgements: `{"result":null,"id":1}`. */
const AckSchema = z.object({
  result: z.unknown(),
  id: z.union([z.number(), z.string(), z.null()]),
});

const PingSchema = z.object({});

/** Decodes one combined-stream frame. Unknown symbols are ignored; unknown shapes throw. */
export function parseBinanceMessage(text: string): CexTickEvent[] {
  const raw = safeJsonParse(text);
  if (AckSchema.safeParse(raw).success) return [];
  const parsed = BookTickerSchema.safeParse(raw);
  if (!parsed.success) {
    throw new FeedParseError(`unexpected Binance frame: ${parsed.error.issues[0]?.message ?? '?'}`);
  }
  const { s: symbol, b, a } = parsed.data.data;
  const chain = BINANCE_SYMBOLS.get(symbol);
  if (chain === undefined) return [];
  return [{ chain, symbol, bid: toPositiveNumber(b, 'bid'), ask: toPositiveNumber(a, 'ask') }];
}

export interface BinanceProtocolOptions {
  fetch?: FetchLike;
  clock?: Clock;
  logger?: Logger;
  random?: RandomFn;
  /** Override of the regional probe URL (tests). */
  pingUrl?: string;
  globalUrl?: string;
  usUrl?: string;
}

export class BinanceProtocol implements CexProtocol {
  readonly venue = 'binance' as const;
  readonly allowedHosts: readonly string[] = BINANCE_HOSTS;
  private readonly logger: Logger;

  constructor(private readonly options: BinanceProtocolOptions = {}) {
    this.logger = options.logger ?? noopLogger;
  }

  /** Probes the global market-data host; HTTP 451 means a US IP → Binance.US. Other failures keep the default. */
  async resolveUrl(): Promise<string> {
    const globalUrl = this.options.globalUrl ?? BINANCE_STREAM_URL;
    const usUrl = this.options.usUrl ?? BINANCE_US_STREAM_URL;
    const pingUrl = this.options.pingUrl ?? BINANCE_PING_URL;
    const clock = this.options.clock ?? systemClock;
    try {
      await withRetry(
        () =>
          fetchJson(pingUrl, PingSchema, {
            allowedHosts: this.allowedHosts,
            fetch: this.options.fetch,
            clock,
            timeoutMs: BINANCE_PROBE_TIMEOUT_MS,
          }),
        {
          attempts: 2,
          baseMs: 200,
          capMs: 500,
          clock,
          random: this.options.random,
          shouldRetry: (error) => !(error instanceof FeedHttpError),
        },
      );
      return globalUrl;
    } catch (error) {
      if (error instanceof FeedHttpError && error.status === 451) {
        this.logger.info({ venue: 'binance' }, 'HTTP 451 from binance.vision, using Binance.US');
        return usUrl;
      }
      this.logger.warn({ venue: 'binance', err: errorMessage(error) }, 'region probe failed');
      return globalUrl;
    }
  }

  subscribeMessages(): readonly string[] {
    return []; // streams are selected in the URL
  }

  parse(text: string): readonly CexTickEvent[] {
    return parseBinanceMessage(text);
  }

  socketOptions() {
    return {
      maxConnectionAgeMs: BINANCE_MAX_CONNECTION_AGE_MS,
      maxOutboundPerSec: BINANCE_MAX_OUTBOUND_PER_SEC,
    };
  }
}

export interface BinanceFeedOptions extends CexFeedOptions {
  pingUrl?: string;
  globalUrl?: string;
  usUrl?: string;
}

export function createBinanceFeed(options: BinanceFeedOptions): CexFeed {
  const protocol = new BinanceProtocol({
    fetch: options.fetch,
    clock: options.clock,
    logger: options.logger,
    random: options.random,
    pingUrl: options.pingUrl,
    globalUrl: options.globalUrl,
    usUrl: options.usUrl,
  });
  return new CexFeed(protocol, options);
}
