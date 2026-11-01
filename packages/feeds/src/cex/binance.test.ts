import { CEX_TAKER_FEE_BPS } from '@arb/core';
import { describe, expect, it } from 'vitest';
import { FeedParseError } from '../errors.js';
import { createFakeClock, flushPromises } from '../testing/fakeClock.js';
import { createFakeFetch, jsonResponse } from '../testing/fakeFetch.js';
import { createRecordingSink } from '../testing/fakeSink.js';
import { createFakeSocketHub } from '../testing/fakeWebSocket.js';
import {
  BINANCE_MAX_CONNECTION_AGE_MS,
  BINANCE_STREAM_URL,
  BINANCE_US_STREAM_URL,
  createBinanceFeed,
  parseBinanceMessage,
} from './binance.js';
import { loadFixtureFrames } from './fixtures.js';

const frames = loadFixtureFrames('binance');

describe('parseBinanceMessage', () => {
  it('decodes bookTicker frames for both chains and ignores other symbols and acks', () => {
    const ticks = frames.flatMap((f) => parseBinanceMessage(f));
    expect(ticks).toEqual([
      { chain: 'solana', symbol: 'SOLUSDT', bid: 151.23, ask: 151.24 },
      { chain: 'ethereum', symbol: 'ETHUSDT', bid: 3012.35, ask: 3012.36 },
    ]);
  });

  it('rejects unknown shapes and non-positive prices', () => {
    expect(() => parseBinanceMessage('{"foo":1}')).toThrow(FeedParseError);
    expect(() => parseBinanceMessage('nope')).toThrow(FeedParseError);
    expect(() =>
      parseBinanceMessage(
        '{"stream":"solusdt@bookTicker","data":{"u":1,"s":"SOLUSDT","b":"0","B":"1","a":"1","A":"1"}}',
      ),
    ).toThrow(FeedParseError);
  });
});

describe('createBinanceFeed', () => {
  it('probes the region, connects to the global host and emits quotes per chain', async () => {
    const clock = createFakeClock();
    const hub = createFakeSocketHub();
    const fetch = createFakeFetch({ '/api/v3/ping': () => jsonResponse({}) });
    const feed = createBinanceFeed({
      notionalUsd: 1_000,
      clock,
      createSocket: hub.factory,
      fetch: fetch.fetch,
      heartbeatTimeoutMs: 0, // the 23 h advance below would otherwise trip the watchdog first
    });
    const solana = createRecordingSink();
    const ethereum = createRecordingSink();
    const solAdapter = feed.adapterFor('solana');
    const ethAdapter = feed.adapterFor('ethereum');
    expect(solAdapter).toMatchObject({
      id: 'binance',
      chain: 'solana',
      kind: 'cex',
      venues: ['binance'],
    });
    await Promise.all([solAdapter.start(solana), ethAdapter.start(ethereum)]);
    expect(hub.sockets).toHaveLength(1);
    expect(hub.current().url).toBe(BINANCE_STREAM_URL);
    expect(hub.current().options.maxPayload).toBe(1_048_576);
    expect(fetch.calls).toHaveLength(1);
    hub.current().open();
    expect(feed.connected).toBe(true);
    for (const frame of frames) hub.current().serverMessage(frame);
    expect(feed.stats).toMatchObject({ frames: 4, quotes: 2, parseErrors: 0 });

    const sol = solana.latest('binance');
    const fee = CEX_TAKER_FEE_BPS.binance / 10_000;
    expect(sol).toMatchObject({
      venue: 'binance',
      chain: 'solana',
      pair: 'SOL/USDC',
      source: 'live',
    });
    expect(sol?.bid).toBe(151.23);
    expect(sol?.ask).toBe(151.24);
    expect(sol?.mid).toBeCloseTo(151.235, 9);
    expect(sol?.buyPrice).toBeCloseTo(151.24 / (1 - fee), 9);
    expect(sol?.sellPrice).toBeCloseTo(151.23 * (1 - fee), 9);
    expect(sol?.fee).toMatchObject({ lpOrTakerBps: 10, networkFeeUsd: 0 });
    expect(sol?.ts).toBe(clock.now());
    const eth = ethereum.latest('binance');
    expect(eth).toMatchObject({ chain: 'ethereum', pair: 'ETH/USDC', bid: 3012.35, ask: 3012.36 });
    expect(solana.quotes).toHaveLength(1);
    expect(ethereum.quotes).toHaveLength(1);
    expect(solana.statuses.map((s) => s.health)).toEqual(['down', 'down', 'live']);
    expect(solana.lastStatus()?.lastTs).toBeNull();

    // proactive reconnect at 23 h is armed on the clock
    expect(clock.pending()).toBeGreaterThan(0);
    clock.advance(BINANCE_MAX_CONNECTION_AGE_MS);
    expect(hub.current().closeCalls[0]?.reason).toBe('max-age');

    await ethAdapter.stop();
    expect(feed.connected).toBe(true);
    await solAdapter.stop();
    await flushPromises();
    expect(feed.connected).toBe(false);
  });

  it('switches to Binance.US on HTTP 451 and applies a USDT basis', async () => {
    const clock = createFakeClock();
    const hub = createFakeSocketHub();
    const fetch = createFakeFetch({ '/api/v3/ping': () => jsonResponse({ code: 0 }, 451) });
    const feed = createBinanceFeed({
      notionalUsd: 1_000,
      quoteBasisBps: 10,
      chains: ['solana'],
      clock,
      createSocket: hub.factory,
      fetch: fetch.fetch,
    });
    const sink = createRecordingSink();
    await feed.adapterFor('solana').start(sink);
    expect(hub.current().url).toBe(BINANCE_US_STREAM_URL);
    hub.current().open();
    hub.current().serverMessage(frames[0] ?? '');
    expect(sink.latest('binance')?.bid).toBeCloseTo(151.23 * 1.001, 9);
    expect(() => feed.adapterFor('ethereum')).toThrow();
    await feed.adapterFor('solana').stop();
  });

  it('counts unparseable frames and invalid levels without throwing', async () => {
    const hub = createFakeSocketHub();
    const fetch = createFakeFetch({ '/api/v3/ping': () => jsonResponse({}) });
    const feed = createBinanceFeed({
      notionalUsd: 1_000,
      createSocket: hub.factory,
      fetch: fetch.fetch,
    });
    const sink = createRecordingSink();
    await feed.adapterFor('solana').start(sink);
    hub.current().open();
    hub.current().serverMessage('garbage');
    hub
      .current()
      .serverMessage(
        '{"stream":"solusdt@bookTicker","data":{"u":1,"s":"SOLUSDT","b":"200","B":"1","a":"100","A":"1"}}',
      );
    expect(feed.stats.parseErrors).toBe(1);
    expect(feed.stats.ignored).toBe(1);
    expect(sink.quotes).toHaveLength(0);
    await feed.adapterFor('solana').stop();
  });
});
