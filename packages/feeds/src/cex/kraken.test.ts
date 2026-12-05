import { CEX_TAKER_FEE_BPS } from '@arb/core';
import { describe, expect, it } from 'vitest';
import { FeedParseError, FeedSubscriptionError } from '../errors.js';
import { createFakeClock, settle } from '../testing/fakeClock.js';
import { createRecordingSink } from '../testing/fakeSink.js';
import { createFakeSocketHub } from '../testing/fakeWebSocket.js';
import { loadFixtureFrames } from './fixtures.js';
import {
  KRAKEN_KEEPALIVE_MS,
  KRAKEN_PING_MESSAGE,
  KRAKEN_WS_URL,
  createKrakenFeed,
  krakenSubscribeMessages,
  parseKrakenMessage,
} from './kraken.js';

const frames = loadFixtureFrames('kraken');

/** Kraken v2 answer to a subscribe request it refuses (one frame per requested symbol). */
const rejected = (symbol: string, error: string): string =>
  JSON.stringify({
    error,
    method: 'subscribe',
    success: false,
    symbol,
    time_in: '2026-10-30T14:21:06.512345Z',
    time_out: '2026-10-30T14:21:06.513456Z',
  });
const SOL_REJECTED = rejected('SOL/USD', 'Currency pair not supported SOL/USD');
const ETH_REJECTED = rejected('ETH/USD', 'Currency pair not supported ETH/USD');

describe('parseKrakenMessage', () => {
  it('decodes snapshot and update ticker frames (JSON numbers) and ignores status/ack/heartbeat/pong', () => {
    const ticks = frames.flatMap((f) => parseKrakenMessage(f));
    expect(ticks).toEqual([
      { chain: 'solana', symbol: 'SOL/USD', bid: 151.18, ask: 151.22, last: 151.2 },
      { chain: 'ethereum', symbol: 'ETH/USD', bid: 3011.5, ask: 3012.6, last: 3012 },
    ]);
  });

  it('rejects unknown channels, unknown methods and string prices', () => {
    expect(() => parseKrakenMessage('{"channel":"book","type":"update","data":[]}')).toThrow(
      FeedParseError,
    );
    expect(() => parseKrakenMessage('{"method":"add_order","success":true}')).toThrow(
      FeedParseError,
    );
    expect(() =>
      parseKrakenMessage(
        '{"channel":"ticker","type":"update","data":[{"symbol":"SOL/USD","bid":"1","ask":"2"}]}',
      ),
    ).toThrow(FeedParseError);
  });
});

describe('parseKrakenMessage subscription rejections', () => {
  it('raises a rejected subscribe (success: false) instead of treating it as an acknowledgement', () => {
    const outcome = (text: string): unknown => {
      try {
        return parseKrakenMessage(text);
      } catch (error) {
        return error;
      }
    };
    const error = outcome(SOL_REJECTED);
    expect(error).toBeInstanceOf(FeedSubscriptionError);
    expect(error).toMatchObject({
      message: 'Currency pair not supported SOL/USD',
      chain: 'solana',
    });
    // No symbol, or one that is not ours: the whole connection is affected.
    const anonymous = outcome('{"method":"subscribe","success":false,"error":"Rate limit"}');
    expect(anonymous).toBeInstanceOf(FeedSubscriptionError);
    expect(anonymous).toMatchObject({ message: 'Rate limit', chain: undefined });
    expect(outcome('{"method":"subscribe","success":false}')).toMatchObject({
      message: 'no reason given',
    });
    // Acknowledgements and pongs stay silent.
    expect(outcome('{"method":"subscribe","success":true,"result":{}}')).toEqual([]);
    expect(outcome('{"method":"pong","time_in":"x","time_out":"y"}')).toEqual([]);
  });
});

describe('createKrakenFeed subscription rejections', () => {
  it('reports the rejection with the exchange text and reconnects with backoff to resubscribe', async () => {
    const clock = createFakeClock();
    const hub = createFakeSocketHub();
    const feed = createKrakenFeed({
      notionalUsd: 1_000,
      clock,
      createSocket: hub.factory,
      random: () => 0.5,
      backoffBaseMs: 1_000,
    });
    const sink = createRecordingSink();
    await feed.adapterFor('solana').start(sink);
    hub.current().open();
    expect(sink.lastStatus()).toMatchObject({ health: 'live', message: 'connected' });
    hub.current().serverMessage(SOL_REJECTED);
    expect(sink.statuses.at(-1)).toMatchObject({
      id: 'kraken',
      health: 'down',
      message: 'subscription rejected: Currency pair not supported SOL/USD',
    });
    expect(feed.stats).toMatchObject({ rejections: 1, parseErrors: 0 });
    // The only chain this connection serves is refused: drop it and let the backoff retry.
    expect(hub.current().terminated).toBe(1);
    await settle(2);
    expect(sink.lastStatus()).toMatchObject({
      health: 'down',
      message: 'closed: subscription-rejected',
    });
    clock.advance(500);
    expect(hub.sockets).toHaveLength(2);
    hub.current().open();
    expect(hub.current().sent).toEqual([...krakenSubscribeMessages()]);
    for (const frame of frames) hub.current().serverMessage(frame);
    expect(sink.latest('kraken')?.ask).toBe(151.22);
    await feed.adapterFor('solana').stop();
  });

  it('keeps the healthy symbol streaming when only the other one is rejected', async () => {
    const clock = createFakeClock();
    const hub = createFakeSocketHub();
    const feed = createKrakenFeed({ notionalUsd: 1_000, clock, createSocket: hub.factory });
    const solana = createRecordingSink();
    const ethereum = createRecordingSink();
    await feed.adapterFor('solana').start(solana);
    await feed.adapterFor('ethereum').start(ethereum);
    hub.current().open();
    hub.current().serverMessage(SOL_REJECTED);
    for (const frame of frames) hub.current().serverMessage(frame);
    expect(solana.lastStatus()).toMatchObject({
      health: 'down',
      message: 'subscription rejected: Currency pair not supported SOL/USD',
    });
    expect(ethereum.lastStatus()).toMatchObject({ health: 'live', message: 'connected' });
    expect(ethereum.latest('kraken')?.ask).toBe(3012.6);
    expect(hub.current().terminated).toBe(0); // ETH/USD is fine: no reconnect churn
    expect(hub.sockets).toHaveLength(1);
    // Once every served symbol is refused there is nothing to protect: reconnect.
    hub.current().serverMessage(ETH_REJECTED);
    expect(ethereum.lastStatus()).toMatchObject({
      health: 'down',
      message: 'subscription rejected: Currency pair not supported ETH/USD',
    });
    expect(hub.current().terminated).toBe(1);
    await settle(2);
    await Promise.all([feed.adapterFor('solana').stop(), feed.adapterFor('ethereum').stop()]);
  });
});

describe('createKrakenFeed', () => {
  it('subscribes with event_trigger bbo, sends keepalive pings and builds 80 bps quotes', async () => {
    const clock = createFakeClock();
    const hub = createFakeSocketHub();
    const feed = createKrakenFeed({ notionalUsd: 1_000, clock, createSocket: hub.factory });
    const solana = createRecordingSink();
    const ethereum = createRecordingSink();
    await feed.adapterFor('solana').start(solana);
    await feed.adapterFor('ethereum').start(ethereum);
    expect(hub.current().url).toBe(KRAKEN_WS_URL);
    hub.current().open();
    expect(hub.current().sent).toEqual([...krakenSubscribeMessages()]);
    expect(JSON.parse(hub.current().sent[0] ?? '{}')).toEqual({
      method: 'subscribe',
      params: { channel: 'ticker', symbol: ['SOL/USD', 'ETH/USD'], event_trigger: 'bbo' },
    });
    for (const frame of frames) hub.current().serverMessage(frame);
    const fee = CEX_TAKER_FEE_BPS.kraken / 10_000;
    const sol = solana.latest('kraken');
    expect(sol?.buyPrice).toBeCloseTo(151.22 / (1 - fee), 9);
    expect(sol?.sellPrice).toBeCloseTo(151.18 * (1 - fee), 9);
    expect(sol?.fee.lpOrTakerBps).toBe(80);
    expect(ethereum.latest('kraken')?.ask).toBe(3012.6);
    clock.advance(KRAKEN_KEEPALIVE_MS);
    expect(hub.current().sent.at(-1)).toBe(KRAKEN_PING_MESSAGE);
    await Promise.all([feed.adapterFor('solana').stop(), feed.adapterFor('ethereum').stop()]);
  });
});
