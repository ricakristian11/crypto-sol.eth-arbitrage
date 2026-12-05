import type { Chain } from '@arb/core';
import { z } from 'zod';
import { FeedParseError, FeedSubscriptionError } from '../errors.js';
import { safeJsonParse } from '../util/json.js';
import { toPositiveNumber } from '../util/numbers.js';
import { CexFeed, type CexFeedOptions, type CexProtocol, type CexTickEvent } from './common.js';

/**
 * Coinbase Advanced Trade public WebSocket: `ticker` channel for SOL-USD / ETH-USD plus the
 * `heartbeats` channel for dead-connection detection (as the official SDK does). No JWT for public
 * channels. Limits: 8 connections/s and 8 unauthenticated messages/s per IP (ARCHITECTURE §4).
 */
export const COINBASE_WS_URL = 'wss://advanced-trade-ws.coinbase.com';
export const COINBASE_HOSTS = ['advanced-trade-ws.coinbase.com'] as const;
export const COINBASE_PRODUCTS = ['SOL-USD', 'ETH-USD'] as const;
export const COINBASE_MAX_OUTBOUND_PER_SEC = 8;

export const COINBASE_SYMBOLS: ReadonlyMap<string, Chain> = new Map<string, Chain>([
  ['SOL-USD', 'solana'],
  ['ETH-USD', 'ethereum'],
]);

const TickerSchema = z.object({
  product_id: z.string(),
  price: z.string().optional(),
  best_bid: z.string(),
  best_ask: z.string(),
});

const TickerEventSchema = z.object({
  type: z.string(),
  tickers: z.array(TickerSchema),
});

const FrameSchema = z.object({
  channel: z.string(),
  events: z.array(z.unknown()).optional(),
});

/** Answer to a request the server refuses (bad product, rate limit): no `channel`, a `message`. */
const ErrorFrameSchema = z.object({ type: z.literal('error'), message: z.string().optional() });

/** Channels that carry no prices and are expected: heartbeats, subscription acks. */
const SILENT_CHANNELS = new Set(['heartbeats', 'subscriptions']);

export function parseCoinbaseMessage(text: string): CexTickEvent[] {
  const raw = safeJsonParse(text);
  const rejection = ErrorFrameSchema.safeParse(raw);
  if (rejection.success) {
    // The only requests this client sends are subscriptions.
    throw new FeedSubscriptionError(rejection.data.message ?? 'no reason given');
  }
  const frame = FrameSchema.safeParse(raw);
  if (!frame.success) {
    throw new FeedParseError(`unexpected Coinbase frame: ${frame.error.issues[0]?.message ?? '?'}`);
  }
  if (SILENT_CHANNELS.has(frame.data.channel)) return [];
  if (frame.data.channel !== 'ticker') {
    throw new FeedParseError(`unexpected Coinbase channel '${frame.data.channel}'`);
  }
  const ticks: CexTickEvent[] = [];
  for (const rawEvent of frame.data.events ?? []) {
    const event = TickerEventSchema.safeParse(rawEvent);
    if (!event.success) {
      throw new FeedParseError(
        `unexpected Coinbase ticker event: ${event.error.issues[0]?.message ?? '?'}`,
      );
    }
    for (const ticker of event.data.tickers) {
      const chain = COINBASE_SYMBOLS.get(ticker.product_id);
      if (chain === undefined) continue;
      const tick: CexTickEvent = {
        chain,
        symbol: ticker.product_id,
        bid: toPositiveNumber(ticker.best_bid, 'best_bid'),
        ask: toPositiveNumber(ticker.best_ask, 'best_ask'),
      };
      if (ticker.price !== undefined && ticker.price !== '') {
        tick.last = toPositiveNumber(ticker.price, 'price');
      }
      ticks.push(tick);
    }
  }
  return ticks;
}

export function coinbaseSubscribeMessages(): readonly string[] {
  return [
    JSON.stringify({ type: 'subscribe', product_ids: [...COINBASE_PRODUCTS], channel: 'ticker' }),
    JSON.stringify({
      type: 'subscribe',
      product_ids: [...COINBASE_PRODUCTS],
      channel: 'heartbeats',
    }),
  ];
}

export class CoinbaseProtocol implements CexProtocol {
  readonly venue = 'coinbase' as const;
  readonly allowedHosts: readonly string[] = COINBASE_HOSTS;

  resolveUrl(): Promise<string> {
    return Promise.resolve(COINBASE_WS_URL);
  }

  subscribeMessages(): readonly string[] {
    return coinbaseSubscribeMessages();
  }

  parse(text: string): readonly CexTickEvent[] {
    return parseCoinbaseMessage(text);
  }

  socketOptions() {
    return { maxOutboundPerSec: COINBASE_MAX_OUTBOUND_PER_SEC };
  }
}

export function createCoinbaseFeed(options: CexFeedOptions): CexFeed {
  return new CexFeed(new CoinbaseProtocol(), options);
}
