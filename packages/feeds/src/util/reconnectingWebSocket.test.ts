import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';
import { afterEach, describe, expect, it } from 'vitest';
import { createFakeClock, type FakeClock } from '../testing/fakeClock.js';
import { ReconnectingWebSocket, type WsStatusEvent } from './reconnectingWebSocket.js';

/**
 * These tests use a real `ws` WebSocketServer on 127.0.0.1 (loopback only) so that protocol-level
 * behaviour (close codes, terminate, maxPayload) is exercised, while every timer of the client goes
 * through the fake clock.
 */
interface TestServer {
  wss: WebSocketServer;
  url: string;
  clients: WebSocket[];
  received: string[];
  /** Close codes the server saw from each client. */
  closeCodes: number[];
  close(): Promise<void>;
}

async function startServer(): Promise<TestServer> {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(wss, 'listening');
  const { port } = wss.address() as AddressInfo;
  const clients: WebSocket[] = [];
  const received: string[] = [];
  const closeCodes: number[] = [];
  wss.on('connection', (socket) => {
    clients.push(socket);
    socket.on('message', (data) =>
      received.push(Buffer.isBuffer(data) ? data.toString('utf8') : ''),
    );
    socket.on('close', (code) => closeCodes.push(code));
  });
  return {
    wss,
    url: `ws://127.0.0.1:${String(port)}`,
    clients,
    received,
    closeCodes,
    close: () =>
      new Promise<void>((resolve) => {
        for (const c of clients) c.terminate();
        wss.close(() => resolve());
      }),
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

interface Harness {
  rws: ReconnectingWebSocket;
  statuses: WsStatusEvent[];
  messages: string[];
  opens: number;
}

function harness(
  url: string,
  clock: FakeClock,
  extra: Partial<ConstructorParameters<typeof ReconnectingWebSocket>[0]> = {},
): Harness {
  const h: Harness = {
    statuses: [],
    messages: [],
    opens: 0,
    rws: undefined as unknown as ReconnectingWebSocket,
  };
  h.rws = new ReconnectingWebSocket({
    url,
    clock,
    random: () => 0.5,
    backoffBaseMs: 1_000,
    backoffCapMs: 8_000,
    heartbeatTimeoutMs: 0,
    onMessage: (text) => h.messages.push(text),
    onOpen: (socket) => {
      h.opens += 1;
      socket.send('hello');
    },
    onStatus: (event) => h.statuses.push(event),
    ...extra,
  });
  return h;
}

describe('ReconnectingWebSocket', () => {
  const servers: TestServer[] = [];
  const sockets: ReconnectingWebSocket[] = [];

  afterEach(async () => {
    await Promise.all(sockets.splice(0).map((s) => s.stop()));
    await Promise.all(servers.splice(0).map((s) => s.close()));
  });

  it('connects, runs the resubscribe hook, delivers messages and stops cleanly', async () => {
    const server = await startServer();
    servers.push(server);
    const clock = createFakeClock();
    const h = harness(server.url, clock);
    sockets.push(h.rws);
    h.rws.start();
    await waitFor(() => h.rws.state === 'open');
    await waitFor(() => server.received.includes('hello'));
    server.clients[0]?.send('tick');
    await waitFor(() => h.messages.includes('tick'));
    expect(h.opens).toBe(1);
    expect(h.rws.stats.connects).toBe(1);
    expect(h.statuses.map((s) => s.state)).toEqual(['connecting', 'open']);
    await h.rws.stop();
    expect(h.rws.state).toBe('stopped');
    await waitFor(() => server.clients[0]?.readyState === 3);
    expect(clock.pending()).toBe(0);
  });

  it('reconnects after a server-side close with full-jitter backoff on the clock', async () => {
    const server = await startServer();
    servers.push(server);
    const clock = createFakeClock();
    const h = harness(server.url, clock);
    sockets.push(h.rws);
    h.rws.start();
    await waitFor(() => h.rws.state === 'open');
    server.clients[0]?.close(1001, 'going away');
    await waitFor(() => h.rws.state === 'closed');
    const closed = h.statuses.find((s) => s.state === 'closed');
    expect(closed?.reason).toBe('going away');
    expect(closed?.code).toBe(1001);
    expect(h.rws.consecutiveRetries).toBe(1);
    // random 0.5 × base 1000 ms = 500 ms before the first reconnect
    clock.advance(499);
    expect(h.rws.state).toBe('closed');
    clock.advance(1);
    await waitFor(() => h.rws.state === 'open');
    expect(h.opens).toBe(2);
    await waitFor(() => server.received.filter((m) => m === 'hello').length === 2);
  });

  it('grows the backoff while the server refuses connections and caps it', async () => {
    const server = await startServer();
    const { url } = server;
    await server.close();
    const clock = createFakeClock();
    const h = harness(url, clock);
    sockets.push(h.rws);
    h.rws.start();
    const closedCount = (): number => h.statuses.filter((s) => s.state === 'closed').length;
    await waitFor(() => closedCount() === 1);
    expect(h.rws.consecutiveRetries).toBe(1);
    const expectedDelays = [500, 1_000, 2_000, 4_000, 4_000];
    for (const [i, delay] of expectedDelays.entries()) {
      clock.advance(delay - 1);
      expect(closedCount()).toBe(i + 1);
      clock.advance(1);
      await waitFor(() => closedCount() === i + 2);
    }
    expect(h.rws.consecutiveRetries).toBe(expectedDelays.length + 1);
    expect(h.rws.state).toBe('closed');
  });

  it('terminates a silent connection through the heartbeat watchdog and reconnects', async () => {
    const server = await startServer();
    servers.push(server);
    const clock = createFakeClock();
    const h = harness(server.url, clock, { heartbeatTimeoutMs: 2_000, heartbeatCheckMs: 500 });
    sockets.push(h.rws);
    h.rws.start();
    await waitFor(() => h.rws.state === 'open');
    clock.advance(1_500);
    expect(h.rws.state).toBe('open');
    clock.advance(1_000);
    await waitFor(() => h.rws.state === 'closed');
    expect(h.statuses.at(-1)?.reason).toBe('heartbeat-timeout');
    await waitFor(() => server.clients[0]?.readyState === 3);
    clock.advance(500);
    await waitFor(() => h.rws.state === 'open');
    expect(h.opens).toBe(2);
  });

  it('resets the backoff after a stable connection', async () => {
    const server = await startServer();
    servers.push(server);
    const clock = createFakeClock();
    const h = harness(server.url, clock, { backoffResetAfterMs: 3_000 });
    sockets.push(h.rws);
    h.rws.start();
    await waitFor(() => h.rws.state === 'open');
    server.clients[0]?.close(1001, 'first');
    await waitFor(() => h.rws.state === 'closed');
    clock.advance(500);
    await waitFor(() => h.rws.state === 'open');
    expect(h.rws.consecutiveRetries).toBe(1);
    clock.advance(3_000); // stable long enough to reset
    server.clients[1]?.close(1001, 'second');
    await waitFor(() => h.rws.state === 'closed');
    expect(h.rws.consecutiveRetries).toBe(1); // reset to 0, then +1 for this retry
  });

  it('reconnects proactively at the maximum connection age', async () => {
    const server = await startServer();
    servers.push(server);
    const clock = createFakeClock();
    const h = harness(server.url, clock, { maxConnectionAgeMs: 10_000 });
    sockets.push(h.rws);
    h.rws.start();
    await waitFor(() => h.rws.state === 'open');
    clock.advance(10_000);
    await waitFor(() => h.rws.state === 'closed');
    expect(h.statuses.at(-1)?.reason).toBe('max-age');
    clock.advance(500);
    await waitFor(() => h.rws.state === 'open');
    expect(h.opens).toBe(2);
  });

  it('throttles outbound messages per second on the clock', async () => {
    const server = await startServer();
    servers.push(server);
    const clock = createFakeClock();
    const h = harness(server.url, clock, { maxOutboundPerSec: 2, onOpen: () => undefined });
    sockets.push(h.rws);
    h.rws.start();
    await waitFor(() => h.rws.state === 'open');
    for (const m of ['a', 'b', 'c', 'd']) expect(h.rws.send(m)).toBe(true);
    await waitFor(() => server.received.length === 2);
    expect(server.received).toEqual(['a', 'b']);
    clock.advance(500);
    await waitFor(() => server.received.length === 3);
    clock.advance(500);
    await waitFor(() => server.received.length === 4);
    expect(server.received).toEqual(['a', 'b', 'c', 'd']);
    expect(h.rws.send('e')).toBe(true);
    await h.rws.stop();
    expect(h.rws.send('late')).toBe(false);
    expect(h.rws.stats.sendsDropped).toBe(1);
  });

  it('closes on frames above maxPayload: 1009 is sent to the peer, nothing is delivered', async () => {
    const server = await startServer();
    servers.push(server);
    const clock = createFakeClock();
    const h = harness(server.url, clock, { maxPayloadBytes: 32 });
    sockets.push(h.rws);
    h.rws.start();
    await waitFor(() => h.rws.state === 'open');
    server.clients[0]?.send('x'.repeat(100));
    await waitFor(() => h.rws.state === 'closed');
    await waitFor(() => server.closeCodes.length === 1);
    expect(server.closeCodes).toEqual([1009]);
    // ws ends the socket right after sending its close frame, so the local code is 1006 (abnormal)
    expect(h.statuses.at(-1)?.code).toBe(1006);
    expect(h.messages).toEqual([]);
  });

  it('counts handler errors instead of propagating them', async () => {
    const server = await startServer();
    servers.push(server);
    const clock = createFakeClock();
    const h = harness(server.url, clock, {
      onMessage: () => {
        throw new Error('bad handler');
      },
    });
    sockets.push(h.rws);
    h.rws.start();
    await waitFor(() => h.rws.state === 'open');
    server.clients[0]?.send('tick');
    await waitFor(() => h.rws.stats.handlerErrors === 1);
    expect(h.rws.state).toBe('open');
  });
});
