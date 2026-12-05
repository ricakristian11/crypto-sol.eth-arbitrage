import type { Chain } from '@arb/core';
import { z } from 'zod';
import { FeedParseError, FeedSubscriptionError } from '../errors.js';
import { safeJsonParse } from '../util/json.js';
import { toPositiveNumber } from '../util/numbers.js';
import { CexFeed, type CexFeedOptions, type CexProtocol, type CexTickEvent } from './common.js';

/**
 * Kraken WebSocket v2: `ticker` channel with `event_trigger: 'bbo'` for SOL/USD and ETH/USD. Prices
 * are JSON numbers. A heartbeat frame arrives ≈ 1/s when idle; the client sends `{"method":"ping"}`
 * as keepalive. Subscriptions are not restored by the server after a reconnect, so the resubscribe
 * hook sends them again (ARCHITECTURE §4).
 */
export const KRAKEN_WS_URL = 'wss://ws.kraken.com/v2';
export const KRAKEN_HOSTS = ['ws.kraken.com'] as const;
export const KRAKEN_SYMBOL_LIST = ['SOL/USD', 'ETH/USD'] as const;
export const KRAKEN_PING_MESSAGE = '{"method":"ping"}';
export const KRAKEN_KEEPALIVE_MS = 30_000;

export const KRAKEN_SYMBOLS: ReadonlyMap<string, Chain> = new Map<string, Chain>([
  ['SOL/USD', 'solana'],
  ['ETH/USD', 'ethereum'],
]);

const TickerDataSchema = z.object({
  symbol: z.string(),
  bid: z.number(),
  ask: z.number(),
  last: z.number().optional(),
});

const TickerFrameSchema = z.object({
  channel: z.literal('ticker'),
  type: z.enum(['snapshot', 'update']),
  data: z.array(TickerDataSchema),
});

const ChannelFrameSchema = z.object({ channel: z.string() });
const MethodFrameSchema = z.object({
  method: z.string(),
  success: z.boolean().optional(),
  /** Present on a refused request, e.g. `Currency pair not supported SOL/USD`. */
  error: z.string().optional(),
  symbol: z.string().optional(),
});

/** Channels without prices: heartbeat and connection status. */
const SILENT_CHANNELS = new Set(['heartbeat', 'status']);
/** Method responses: subscribe acks and pongs. */
const SILENT_METHODS = new Set(['subscribe', 'unsubscribe', 'pong', 'ping']);

export function parseKrakenMessage(text: string): CexTickEvent[] {
  const raw = safeJsonParse(text);
  const method = MethodFrameSchema.safeParse(raw);
  if (method.success) {
    const { method: name, success, error, symbol } = method.data;
    if (name === 'subscribe' && success === false) {
      // Not an acknowledgement: the socket stays open but no ticker will ever arrive.
      throw new FeedSubscriptionError(
        error ?? 'no reason given',
        symbol === undefined ? undefined : KRAKEN_SYMBOLS.get(symbol),
      );
    }
    if (SILENT_METHODS.has(name)) return [];
    throw new FeedParseError(`unexpected Kraken method frame '${method.data.method}'`);
  }
  const channel = ChannelFrameSchema.safeParse(raw);
  if (!channel.success) {
    throw new FeedParseError(`unexpected Kraken frame: ${channel.error.issues[0]?.message ?? '?'}`);
  }
  if (SILENT_CHANNELS.has(channel.data.channel)) return [];
  const frame = TickerFrameSchema.safeParse(raw);
  if (!frame.success) {
    throw new FeedParseError(`unexpected Kraken frame: ${frame.error.issues[0]?.message ?? '?'}`);
  }
  const ticks: CexTickEvent[] = [];
  for (const entry of frame.data.data) {
    const chain = KRAKEN_SYMBOLS.get(entry.symbol);
    if (chain === undefined) continue;
    const tick: CexTickEvent = {
      chain,
      symbol: entry.symbol,
      bid: toPositiveNumber(entry.bid, 'bid'),
      ask: toPositiveNumber(entry.ask, 'ask'),
    };
    if (entry.last !== undefined) tick.last = toPositiveNumber(entry.last, 'last');
    ticks.push(tick);
  }
  return ticks;
}

export function krakenSubscribeMessages(): readonly string[] {
  return [
    JSON.stringify({
      method: 'subscribe',
      params: { channel: 'ticker', symbol: [...KRAKEN_SYMBOL_LIST], event_trigger: 'bbo' },
    }),
  ];
}

export class KrakenProtocol implements CexProtocol {
  readonly venue = 'kraken' as const;
  readonly allowedHosts: readonly string[] = KRAKEN_HOSTS;

  resolveUrl(): Promise<string> {
    return Promise.resolve(KRAKEN_WS_URL);
  }

  subscribeMessages(): readonly string[] {
    return krakenSubscribeMessages();
  }

  parse(text: string): readonly CexTickEvent[] {
    return parseKrakenMessage(text);
  }

  socketOptions() {
    return { keepalive: { intervalMs: KRAKEN_KEEPALIVE_MS, message: KRAKEN_PING_MESSAGE } };
  }
}

export function createKrakenFeed(options: CexFeedOptions): CexFeed {
  return new CexFeed(new KrakenProtocol(), options);
}
