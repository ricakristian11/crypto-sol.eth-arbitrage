import { CEX_TAKER_FEE_BPS } from '@arb/core';
import { describe, expect, it } from 'vitest';
import { FeedParseError } from '../errors.js';
import { createFakeClock } from '../testing/fakeClock.js';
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
