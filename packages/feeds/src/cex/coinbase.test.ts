import { CEX_TAKER_FEE_BPS } from '@arb/core';
import { describe, expect, it } from 'vitest';
import { FeedParseError, FeedSubscriptionError } from '../errors.js';
import { createFakeClock, settle } from '../testing/fakeClock.js';
import { createRecordingSink } from '../testing/fakeSink.js';
import { createFakeSocketHub } from '../testing/fakeWebSocket.js';
import {
  COINBASE_WS_URL,
  coinbaseSubscribeMessages,
  createCoinbaseFeed,
  parseCoinbaseMessage,
} from './coinbase.js';
import { loadFixtureFrames } from './fixtures.js';

const frames = loadFixtureFrames('coinbase');

describe('parseCoinbaseMessage', () => {
  it('decodes ticker snapshots and updates, ignores heartbeats and subscription acks', () => {
    const ticks = frames.flatMap((f) => parseCoinbaseMessage(f));
    expect(ticks).toEqual([
      { chain: 'solana', symbol: 'SOL-USD', bid: 151.19, ask: 151.21, last: 151.2 },
      { chain: 'ethereum', symbol: 'ETH-USD', bid: 3011.9, ask: 3012.05, last: 3011.98 },
      { chain: 'solana', symbol: 'SOL-USD', bid: 151.21, ask: 151.23, last: 151.22 },
    ]);
  });

  it('rejects unknown channels and malformed tickers', () => {
    expect(() => parseCoinbaseMessage('{"channel":"l2_data","events":[]}')).toThrow(FeedParseError);
    expect(() =>
      parseCoinbaseMessage(
        '{"channel":"ticker","events":[{"type":"update","tickers":[{"product_id":"SOL-USD"}]}]}',
      ),
    ).toThrow(FeedParseError);
    expect(() => parseCoinbaseMessage('[]')).toThrow(FeedParseError);
  });
});

describe('createCoinbaseFeed', () => {
  it('subscribes to ticker and heartbeats on open and builds quotes with the 90 bps taker fee', async () => {
    const clock = createFakeClock();
    const hub = createFakeSocketHub();
    const feed = createCoinbaseFeed({ notionalUsd: 1_000, clock, createSocket: hub.factory });
    const solana = createRecordingSink();
    const ethereum = createRecordingSink();
    await feed.adapterFor('solana').start(solana);
    await feed.adapterFor('ethereum').start(ethereum);
    expect(hub.current().url).toBe(COINBASE_WS_URL);
    hub.current().open();
    expect(hub.current().sent).toEqual([...coinbaseSubscribeMessages()]);
    expect(JSON.parse(hub.current().sent[0] ?? '{}')).toEqual({
      type: 'subscribe',
      product_ids: ['SOL-USD', 'ETH-USD'],
      channel: 'ticker',
    });
    for (const frame of frames) hub.current().serverMessage(frame);
    expect(solana.quotes).toHaveLength(2);
    expect(ethereum.quotes).toHaveLength(1);
    const fee = CEX_TAKER_FEE_BPS.coinbase / 10_000;
    const sol = solana.latest('coinbase');
    expect(sol?.buyPrice).toBeCloseTo(151.23 / (1 - fee), 9);
    expect(sol?.sellPrice).toBeCloseTo(151.21 * (1 - fee), 9);
    expect(sol?.fee.lpOrTakerBps).toBe(90);
    expect(ethereum.latest('coinbase')?.mid).toBeCloseTo((3011.9 + 3012.05) / 2, 9);
    await Promise.all([feed.adapterFor('solana').stop(), feed.adapterFor('ethereum').stop()]);
  });

  it('raises a `type: "error"` frame as a rejected subscription', () => {
    const parse = (): unknown =>
      parseCoinbaseMessage('{"type":"error","message":"rate limit exceeded"}');
    expect(parse).toThrow(FeedSubscriptionError);
    expect(parse).toThrow('rate limit exceeded');
    expect(() => parseCoinbaseMessage('{"type":"error"}')).toThrow('no reason given');
  });

  it('reports a rejected subscription on every chain and reconnects to resubscribe', async () => {
    const clock = createFakeClock();
    const hub = createFakeSocketHub();
    const feed = createCoinbaseFeed({
      notionalUsd: 1_000,
      clock,
      createSocket: hub.factory,
      random: () => 0.5,
      backoffBaseMs: 1_000,
    });
    const solana = createRecordingSink();
    const ethereum = createRecordingSink();
    await feed.adapterFor('solana').start(solana);
    await feed.adapterFor('ethereum').start(ethereum);
    hub.current().open();
    hub.current().serverMessage('{"type":"error","message":"rate limit exceeded"}');
    for (const sink of [solana, ethereum]) {
      expect(sink.statuses.at(-1)).toMatchObject({
        id: 'coinbase',
        health: 'down',
        message: 'subscription rejected: rate limit exceeded',
      });
    }
    expect(feed.stats).toMatchObject({ rejections: 1, parseErrors: 0 });
    expect(hub.current().terminated).toBe(1);
    await settle(2);
    clock.advance(500);
    expect(hub.sockets).toHaveLength(2);
    hub.current().open();
    expect(hub.current().sent).toEqual([...coinbaseSubscribeMessages()]);
    for (const frame of frames) hub.current().serverMessage(frame);
    expect(solana.latest('coinbase')?.ask).toBe(151.23);
    await Promise.all([feed.adapterFor('solana').stop(), feed.adapterFor('ethereum').stop()]);
  });

  it('reports connection loss as down and resubscribes after the reconnect', async () => {
    const clock = createFakeClock();
    const hub = createFakeSocketHub();
    const feed = createCoinbaseFeed({
      notionalUsd: 1_000,
      clock,
      createSocket: hub.factory,
      random: () => 0.5,
      backoffBaseMs: 1_000,
    });
    const sink = createRecordingSink();
    await feed.adapterFor('solana').start(sink);
    hub.current().open();
    hub.current().serverClose(1006, '');
    expect(sink.lastStatus()?.health).toBe('down');
    expect(sink.lastStatus()?.message).toContain('closed');
    clock.advance(500);
    expect(hub.sockets).toHaveLength(2);
    hub.current().open();
    expect(hub.current().sent).toHaveLength(2);
    expect(sink.lastStatus()?.health).toBe('live');
    await feed.adapterFor('solana').stop();
  });
});
