import net from 'node:net';
import { WsEnvelopeSchema, type WsEnvelope } from '@arb/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { createTestServer, type TestServer } from '../testing/testServer.js';
import { WS_CLOSE, WS_CLOSE_GRACE_MS, WS_MAX_PAYLOAD_BYTES } from './hub.js';

let server: TestServer | null = null;
const sockets: WebSocket[] = [];
const rawSockets: net.Socket[] = [];
afterEach(async () => {
  for (const ws of sockets.splice(0)) ws.terminate();
  for (const raw of rawSockets.splice(0)) raw.destroy();
  await server?.close();
  server = null;
});

/**
 * A WebSocket peer that completes the upgrade and then misbehaves: it never answers a close frame
 * and keeps the TCP connection open, which a `ws` client cannot be made to do.
 */
interface RawPeer {
  socket: net.Socket;
  /** Bytes received after the 101 response. */
  received: () => Buffer;
  /** Resolves when the server ends or destroys the connection. */
  closed: Promise<void>;
  isClosed: () => boolean;
  sendText: (text: string) => void;
}

/** One masked client text frame (RFC 6455 §5.2), payload < 64 KiB. */
function clientFrame(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8');
  const mask = Buffer.from([0x11, 0x22, 0x33, 0x44]);
  const header =
    payload.length < 126
      ? Buffer.from([0x81, 0x80 | payload.length])
      : Buffer.from([0x81, 0x80 | 126, payload.length >> 8, payload.length & 0xff]);
  const masked = Buffer.from(payload);
  for (let i = 0; i < masked.length; i += 1) masked[i] = (masked[i] ?? 0) ^ (mask[i % 4] ?? 0);
  return Buffer.concat([header, mask, masked]);
}

function rawConnect(url: string): Promise<RawPeer> {
  const { port, hostname } = new URL(url);
  return new Promise((resolve, reject) => {
    const socket = net.connect(Number(port), hostname);
    rawSockets.push(socket);
    let buffer = Buffer.alloc(0);
    let upgraded = false;
    let done = false;
    const closed = new Promise<void>((resolveClosed) => {
      socket.once('close', () => {
        done = true;
        resolveClosed();
      });
    });
    socket.on('error', () => undefined);
    socket.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (upgraded) return;
      const end = buffer.indexOf('\r\n\r\n');
      if (end === -1) return;
      const head = buffer.subarray(0, end).toString('latin1');
      buffer = buffer.subarray(end + 4);
      if (!head.startsWith('HTTP/1.1 101')) {
        reject(new Error(`upgrade refused: ${head.split('\r\n')[0] ?? ''}`));
        return;
      }
      upgraded = true;
      resolve({
        socket,
        received: () => buffer,
        closed,
        isClosed: () => done,
        sendText: (text) => {
          if (!socket.destroyed) socket.write(clientFrame(text));
        },
      });
    });
    socket.once('error', reject);
    socket.write(
      [
        'GET /ws HTTP/1.1',
        `Host: ${hostname}:${port}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
        'Sec-WebSocket-Version: 13',
        '',
        '',
      ].join('\r\n'),
    );
  });
}

/** Status code of the first close frame in what a raw peer received (server frames are unmasked). */
function closeCodeOf(bytes: Buffer): number | null {
  let offset = 0;
  while (offset + 2 <= bytes.length) {
    const opcode = (bytes[offset] ?? 0) & 0x0f;
    let length = (bytes[offset + 1] ?? 0) & 0x7f;
    let header = 2;
    if (length === 126) {
      if (offset + 4 > bytes.length) return null;
      length = bytes.readUInt16BE(offset + 2);
      header = 4;
    } else if (length === 127) {
      if (offset + 10 > bytes.length) return null;
      length = Number(bytes.readBigUInt64BE(offset + 2));
      header = 10;
    }
    if (offset + header + length > bytes.length) return null;
    if (opcode === 0x8) return length >= 2 ? bytes.readUInt16BE(offset + header) : 1005;
    offset += header + length;
  }
  return null;
}

async function until(condition: () => boolean, what: string, ms = 3_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function connect(url: string, options: WebSocket.ClientOptions = {}): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${url}/ws`, options);
    sockets.push(ws);
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

function rawToText(data: WebSocket.RawData): string {
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data).toString('utf8');
}

function nextEnvelope(ws: WebSocket, type?: WsEnvelope['type']): Promise<WsEnvelope> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`timed out waiting for ${type ?? 'a message'}`)),
      5_000,
    );
    const onMessage = (data: WebSocket.RawData): void => {
      const envelope = WsEnvelopeSchema.parse(JSON.parse(rawToText(data)));
      if (type !== undefined && envelope.type !== type) return;
      clearTimeout(timer);
      ws.off('message', onMessage);
      resolve(envelope);
    };
    ws.on('message', onMessage);
  });
}

function closed(ws: WebSocket): Promise<number> {
  return new Promise((resolve) => {
    ws.once('close', (code) => resolve(code));
  });
}

describe('WebSocket hub', () => {
  it('hello → snapshot; a tick → quotes and opportunities; chain switch → chain_changed', async () => {
    server = await createTestServer();
    const { app, ticks } = server;
    const ws = await connect(await server.listen());

    ws.send(JSON.stringify({ type: 'hello', chain: 'ethereum' }));
    const snapshot = await nextEnvelope(ws, 'snapshot');
    expect(snapshot.chain).toBe('ethereum');
    if (snapshot.type !== 'snapshot') throw new Error('unreachable');
    expect(snapshot.payload.quotes.length).toBe(7);
    expect(snapshot.payload.quotes.every((q) => q.pair === 'ETH/USDC')).toBe(true);
    expect(snapshot.payload.paperState.chain).toBe('ethereum');
    expect(snapshot.payload.feeds.length).toBe(7);
    expect(snapshot.payload.signals.chain).toBe('ethereum');

    const quotesP = nextEnvelope(ws, 'quotes');
    const oppsP = nextEnvelope(ws, 'opportunities');
    ticks(1);
    const quotes = await quotesP;
    const opps = await oppsP;
    expect(quotes.chain).toBe('ethereum');
    expect(opps.chain).toBe('ethereum');
    if (quotes.type !== 'quotes' || opps.type !== 'opportunities') throw new Error('unreachable');
    expect(quotes.payload.length).toBe(7);
    expect(opps.payload.length).toBe(42);
    expect(opps.payload[0]?.gate).not.toBeNull();

    const changedP = nextEnvelope(ws, 'chain_changed');
    const put = await app.inject({
      method: 'PUT',
      url: '/api/chain',
      payload: { chain: 'ethereum' },
    });
    expect(put.statusCode).toBe(200);
    const changed = await changedP;
    expect(changed.payload).toEqual({ chain: 'ethereum' });

    // A new hello re-targets the connection and gets a fresh snapshot for that chain.
    ws.send(JSON.stringify({ type: 'hello', chain: 'solana' }));
    const again = await nextEnvelope(ws, 'snapshot');
    expect(again.chain).toBe('solana');
    expect(server.app.hub.connectionCount).toBe(1);
  });

  it('clients without a chain follow the active chain', async () => {
    server = await createTestServer({ ACTIVE_CHAIN: 'ethereum' });
    const ws = await connect(await server.listen());
    ws.send(JSON.stringify({ type: 'hello' }));
    const snapshot = await nextEnvelope(ws, 'snapshot');
    expect(snapshot.chain).toBe('ethereum');
    server.orchestrator.setActiveChain('solana');
    const quotesP = nextEnvelope(ws, 'quotes');
    server.ticks(1);
    expect((await quotesP).chain).toBe('solana');
  });

  it('broadcasts trades, paper state, patterns and signals as valid envelopes', async () => {
    server = await createTestServer({ LLM_MIN_SAMPLES: '1' });
    const ws = await connect(await server.listen());
    ws.send(JSON.stringify({ type: 'hello', chain: 'solana' }));
    await nextEnvelope(ws, 'snapshot');
    const types = new Set<string>();
    ws.on('message', (data: WebSocket.RawData) => {
      types.add(WsEnvelopeSchema.parse(JSON.parse(rawToText(data))).type);
    });
    const patternsP = nextEnvelope(ws, 'patterns');
    // Asynchronous ticks: the client must drain its socket between broadcasts, otherwise the hub
    // (correctly) drops it as a slow consumer.
    await server.clock.advanceAsync(150_000, 1_000);
    const mine = await server.app.inject({
      method: 'POST',
      url: '/api/patterns/mine',
      payload: {},
    });
    expect(mine.statusCode).toBe(200);
    const patterns = await patternsP;
    if (patterns.type !== 'patterns') throw new Error('unreachable');
    expect(patterns.payload.length).toBeGreaterThan(0);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(types.has('paper_state')).toBe(true);
    expect(types.has('signals')).toBe(true);
    expect(types.has('quotes')).toBe(true);
    // feed_status goes out on a health/source/message change only (ARCHITECTURE §6); the simulated
    // feeds stay live for the whole window, so none is expected after the snapshot.
    expect(types.has('feed_status')).toBe(false);
  });

  it('closes on an oversized frame, invalid JSON, a bad message, binary data and flooding', async () => {
    server = await createTestServer();
    const url = await server.listen();

    const big = await connect(url);
    const bigClosed = closed(big);
    big.send('x'.repeat(WS_MAX_PAYLOAD_BYTES + 1));
    expect(await bigClosed).toBe(WS_CLOSE.messageTooBig);

    const junk = await connect(url);
    const junkClosed = closed(junk);
    junk.send('{not json');
    expect(await junkClosed).toBe(WS_CLOSE.unsupportedData);

    const wrong = await connect(url);
    const wrongClosed = closed(wrong);
    wrong.send(JSON.stringify({ type: 'subscribe', chain: 'solana' }));
    expect(await wrongClosed).toBe(WS_CLOSE.unsupportedData);

    const proto = await connect(url);
    const protoClosed = closed(proto);
    proto.send('{"type":"hello","__proto__":{"x":1}}');
    expect(await protoClosed).toBe(WS_CLOSE.unsupportedData);

    const binary = await connect(url);
    const binaryClosed = closed(binary);
    binary.send(Buffer.from([1, 2, 3]));
    expect(await binaryClosed).toBe(WS_CLOSE.unsupportedData);

    const flood = await connect(url);
    const floodClosed = closed(flood);
    for (let i = 0; i < 40; i += 1) flood.send(JSON.stringify({ type: 'hello' }));
    expect(await floodClosed).toBe(WS_CLOSE.policyViolation);
    expect(server.app.hub.stats().closedForAbuse).toBeGreaterThanOrEqual(4);
  });

  it('enforces the connection caps', async () => {
    server = await createTestServer({ WS_MAX_CONNECTIONS: '2', WS_MAX_CONNECTIONS_PER_IP: '5' });
    const url = await server.listen();
    await connect(url);
    await connect(url);
    const third = await connect(url);
    expect(await closed(third)).toBe(WS_CLOSE.tryAgainLater);
    expect(server.app.hub.stats().refused).toBe(1);
    await server.close();

    server = await createTestServer({ WS_MAX_CONNECTIONS: '10', WS_MAX_CONNECTIONS_PER_IP: '1' });
    const url2 = await server.listen();
    await connect(url2);
    const second = await connect(url2);
    expect(await closed(second)).toBe(WS_CLOSE.policyViolation);
  });

  it('terminates sockets that miss two heartbeats and those that never say hello', async () => {
    server = await createTestServer();
    const url = await server.listen();
    const { clock } = server;

    const silent = await connect(url);
    const silentClosed = closed(silent);
    await clock.advanceAsync(10_000, 5_000);
    expect(await silentClosed).toBe(WS_CLOSE.policyViolation);

    const mute = await connect(url, { autoPong: false });
    mute.send(JSON.stringify({ type: 'hello' }));
    await nextEnvelope(mute, 'snapshot');
    const muteClosed = closed(mute);
    await clock.advanceAsync(90_000, 30_000);
    expect(await muteClosed).toBe(1006);

    const healthy = await connect(url);
    healthy.send(JSON.stringify({ type: 'hello' }));
    await nextEnvelope(healthy, 'snapshot');
    await clock.advanceAsync(90_000, 30_000);
    expect(healthy.readyState).toBe(WebSocket.OPEN);
  });

  it('makes a socket closed for cause inert, keeps it counted and terminates it after the grace', async () => {
    server = await createTestServer({ WS_MAX_CONNECTIONS_PER_IP: '1' });
    const url = await server.listen();
    const { clock } = server;
    const hub = server.app.hub;
    const warn = vi.spyOn(server.logger, 'warn');

    const peer = await rawConnect(url);
    await until(() => hub.stats().connections === 1, 'the raw peer to be accepted');
    peer.sendText('{not json');
    await until(() => closeCodeOf(peer.received()) !== null, 'the close frame');
    expect(closeCodeOf(peer.received())).toBe(WS_CLOSE.unsupportedData);

    // The peer ignores the close frame and floods. Nothing may be handled or logged any more.
    for (let i = 0; i < 400; i += 1) peer.sendText('{"type":"hello"}');
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(hub.stats().closedForAbuse).toBe(1);
    expect(warn.mock.calls.filter((call) => call[1] === 'ws client closed').length).toBe(1);

    // Still open, so it still occupies its address's only slot.
    expect(peer.isClosed()).toBe(false);
    expect(hub.stats().connections).toBe(1);
    const second = await connect(url);
    expect(await closed(second)).toBe(WS_CLOSE.policyViolation);
    expect(hub.stats().refused).toBe(1);

    // One tick short of the grace it is still there; at the grace it is destroyed and uncounted.
    clock.advance(WS_CLOSE_GRACE_MS - 1);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(peer.isClosed()).toBe(false);
    clock.advance(1);
    await peer.closed;
    await until(() => hub.stats().connections === 0, 'the slot to be released');
    const third = await connect(url);
    third.send(JSON.stringify({ type: 'hello' }));
    expect((await nextEnvelope(third, 'snapshot')).type).toBe('snapshot');
  });

  it('terminates a refused socket that ignores the close frame', async () => {
    server = await createTestServer({ WS_MAX_CONNECTIONS: '1', WS_MAX_CONNECTIONS_PER_IP: '5' });
    const url = await server.listen();
    const { clock } = server;
    const hub = server.app.hub;
    await connect(url);

    const peer = await rawConnect(url);
    await until(() => closeCodeOf(peer.received()) !== null, 'the refusal');
    expect(closeCodeOf(peer.received())).toBe(WS_CLOSE.tryAgainLater);
    for (let i = 0; i < 100; i += 1) peer.sendText('{"type":"hello"}');
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(hub.stats()).toMatchObject({ connections: 1, refused: 1, closedForAbuse: 0 });
    expect(hub.stats().closing).toBe(1);
    expect(peer.isClosed()).toBe(false);

    clock.advance(WS_CLOSE_GRACE_MS);
    await peer.closed;
    await until(() => hub.stats().closing === 0, 'the refused socket to be forgotten');
    expect(hub.stats().connections).toBe(1);
  });

  it('terminates a silent socket that ignores the hello-timeout close', async () => {
    server = await createTestServer();
    const url = await server.listen();
    const { clock } = server;
    const hub = server.app.hub;
    const peer = await rawConnect(url);
    await until(() => hub.stats().connections === 1, 'the raw peer to be accepted');
    clock.advance(10_000);
    await until(() => closeCodeOf(peer.received()) !== null, 'the hello-timeout close frame');
    expect(closeCodeOf(peer.received())).toBe(WS_CLOSE.policyViolation);
    expect(hub.stats()).toMatchObject({ connections: 1, closedForAbuse: 1 });
    clock.advance(WS_CLOSE_GRACE_MS);
    await peer.closed;
    await until(() => hub.stats().connections === 0, 'the slot to be released');
  });
});
