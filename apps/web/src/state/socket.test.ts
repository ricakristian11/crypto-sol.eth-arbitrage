import { describe, expect, it } from 'vitest';
import type { WsEnvelope } from '@arb/core/wire';
import { OPPORTUNITY, T0 } from '../__fixtures__/wire.js';
import type { SocketClientOptions, WebSocketLike } from './socket.js';
import { WS_OPEN, backoffDelay, createSocketClient, wsUrlFor } from './socket.js';
import type { ConnectionStatus } from './store.js';

class FakeSocket implements WebSocketLike {
  static instances: FakeSocket[] = [];
  readyState = 0;
  sent: string[] = [];
  closed: { code?: number; reason?: string }[] = [];
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  constructor(public readonly url: string) {
    FakeSocket.instances.push(this);
  }
  send(data: string): void {
    this.sent.push(data);
  }
  close(code?: number, reason?: string): void {
    this.closed.push({ code, reason });
    this.readyState = 3;
  }
  open(): void {
    this.readyState = WS_OPEN;
    this.onopen?.(new Event('open'));
  }
  message(data: unknown): void {
    this.onmessage?.({ data } as MessageEvent);
  }
  drop(): void {
    this.readyState = 3;
    this.onclose?.({ code: 1006 } as CloseEvent);
  }
}

interface Harness {
  envelopes: WsEnvelope[];
  statuses: ConnectionStatus[];
  errors: string[];
  timers: { fn: () => void; ms: number }[];
  chain: 'solana' | 'ethereum';
}

function harness(overrides: Partial<SocketClientOptions> = {}) {
  const h: Harness = { envelopes: [], statuses: [], errors: [], timers: [], chain: 'solana' };
  FakeSocket.instances = [];
  const client = createSocketClient({
    url: 'ws://test/ws',
    getChain: () => h.chain,
    onEnvelope: (e) => h.envelopes.push(e),
    onStatus: (s) => h.statuses.push(s),
    onError: (m) => h.errors.push(m),
    WebSocketImpl: FakeSocket,
    baseDelayMs: 100,
    maxDelayMs: 1000,
    random: () => 1,
    schedule: (fn, ms) => {
      const handle = { fn, ms };
      h.timers.push(handle);
      return handle;
    },
    cancel: (handle) => {
      h.timers = h.timers.filter((t) => t !== handle);
    },
    ...overrides,
  });
  return { h, client };
}

const quotesFrame = (ts: number, chain: 'solana' | 'ethereum' = 'solana'): string =>
  JSON.stringify({ type: 'quotes', chain, ts, payload: [] } satisfies WsEnvelope);

describe('wsUrlFor / backoffDelay', () => {
  it('derives the socket URL from the page origin', () => {
    expect(wsUrlFor('http://localhost:5173')).toBe('ws://localhost:5173/ws');
    expect(wsUrlFor('https://arb.example.com')).toBe('wss://arb.example.com/ws');
  });
  it('grows exponentially with full jitter and a cap', () => {
    expect(backoffDelay(0, 500, 30_000, () => 1)).toBe(500);
    expect(backoffDelay(3, 500, 30_000, () => 1)).toBe(4000);
    expect(backoffDelay(10, 500, 30_000, () => 1)).toBe(30_000);
    expect(backoffDelay(3, 500, 30_000, () => 0.5)).toBe(2000);
    expect(backoffDelay(3, 500, 30_000, () => 0)).toBe(0);
  });
});

describe('createSocketClient', () => {
  it('sends hello on open and again when the chain changes', () => {
    const { h, client } = harness();
    client.start();
    expect(h.statuses).toEqual(['connecting']);
    const ws = FakeSocket.instances[0]!;
    expect(ws.url).toBe('ws://test/ws');
    ws.open();
    expect(h.statuses).toEqual(['connecting', 'open']);
    expect(ws.sent).toEqual([JSON.stringify({ type: 'hello', chain: 'solana' })]);
    h.chain = 'ethereum';
    client.setChain('ethereum');
    expect(ws.sent[1]).toBe(JSON.stringify({ type: 'hello', chain: 'ethereum' }));
  });

  it('validates every frame with the wire schema and reports invalid ones', () => {
    const { h, client } = harness();
    client.start();
    const ws = FakeSocket.instances[0]!;
    ws.open();
    const good: WsEnvelope = {
      type: 'opportunities',
      chain: 'solana',
      ts: T0,
      payload: [OPPORTUNITY],
    };
    ws.message(JSON.stringify(good));
    ws.message('not json');
    ws.message(JSON.stringify({ type: 'opportunities', chain: 'mars', ts: T0, payload: [] }));
    ws.message(new ArrayBuffer(2));
    expect(h.envelopes).toEqual([good]);
    expect(client.invalidMessages()).toBe(3);
    expect(h.errors).toHaveLength(2);
  });

  it('reconnects with exponential backoff and resets after a valid message', () => {
    const { h, client } = harness();
    client.start();
    const first = FakeSocket.instances[0]!;
    first.drop();
    expect(h.statuses.at(-1)).toBe('reconnecting');
    expect(h.timers.map((t) => t.ms)).toEqual([100]);
    h.timers.shift()!.fn();
    const second = FakeSocket.instances[1]!;
    second.drop();
    expect(h.timers.map((t) => t.ms)).toEqual([200]);
    h.timers.shift()!.fn();
    const third = FakeSocket.instances[2]!;
    third.open();
    expect(client.attempts()).toBe(2);
    third.message(
      JSON.stringify({
        type: 'chain_changed',
        chain: 'solana',
        ts: T0,
        payload: { chain: 'solana' },
      }),
    );
    expect(client.attempts()).toBe(0);
    third.drop();
    expect(h.timers.map((t) => t.ms)).toEqual([100]);
  });

  it('stop closes the socket, cancels the pending reconnect and ignores late events', () => {
    const { h, client } = harness();
    client.start();
    const ws = FakeSocket.instances[0]!;
    ws.drop();
    expect(h.timers).toHaveLength(1);
    client.stop();
    expect(h.timers).toHaveLength(0);
    expect(h.statuses.at(-1)).toBe('closed');
    client.start();
    const ws2 = FakeSocket.instances[1]!;
    ws2.open();
    client.stop();
    expect(ws2.closed).toEqual([{ code: 1000, reason: 'client stopped' }]);
    ws2.message(
      JSON.stringify({
        type: 'chain_changed',
        chain: 'solana',
        ts: T0,
        payload: { chain: 'solana' },
      }),
    );
    expect(h.envelopes).toEqual([]);
  });

  it('reports a constructor failure and schedules a retry', () => {
    const h: Harness = { envelopes: [], statuses: [], errors: [], timers: [], chain: 'solana' };
    const client = createSocketClient({
      url: 'ws://test/ws',
      getChain: () => h.chain,
      onEnvelope: (e) => h.envelopes.push(e),
      onStatus: (s) => h.statuses.push(s),
      onError: (m) => h.errors.push(m),
      WebSocketImpl: class {
        constructor() {
          throw new Error('SecurityError');
        }
      } as unknown as typeof FakeSocket,
      schedule: (fn, ms) => {
        h.timers.push({ fn, ms });
        return 1;
      },
      cancel: () => undefined,
      random: () => 1,
    });
    client.start();
    expect(h.errors).toEqual(['WebSocket: SecurityError']);
    expect(h.timers).toHaveLength(1);
    client.stop();
  });
});

describe('createSocketClient: staleness watchdog', () => {
  it('closes a socket that went silent and reconnects, so REST polling can take over', () => {
    // Half-open connection (laptop sleep, a proxy dropping the flow): no close event ever comes.
    const { h, client } = harness();
    client.start();
    const ws = FakeSocket.instances[0]!;
    ws.open();
    ws.message(quotesFrame(T0));
    ws.message(quotesFrame(T0 + 1000));
    // 1 s ticks: silence for the 15 s floor means the stream is dead.
    expect(h.timers.map((t) => t.ms)).toEqual([15_000]);
    expect(h.statuses.at(-1)).toBe('open');
    h.timers.shift()!.fn();
    expect(ws.closed).toEqual([{ code: 4000, reason: 'no data' }]);
    expect(h.statuses.at(-1)).toBe('reconnecting');
    expect(h.timers.map((t) => t.ms)).toEqual([100]);
    // Whatever the dead socket still reports is ignored.
    ws.message(quotesFrame(T0 + 2000));
    ws.drop();
    expect(h.envelopes).toHaveLength(2);
    expect(h.timers).toHaveLength(1);
    h.timers.shift()!.fn();
    expect(FakeSocket.instances).toHaveLength(2);
    const next = FakeSocket.instances[1]!;
    next.open();
    expect(h.statuses.at(-1)).toBe('open');
    expect(next.sent).toEqual([JSON.stringify({ type: 'hello', chain: 'solana' })]);
  });

  it('re-arms on every valid envelope and only on valid ones', () => {
    const { h, client } = harness({ staleAfterMs: 5_000 });
    client.start();
    const ws = FakeSocket.instances[0]!;
    ws.open();
    const armedOnOpen = h.timers[0];
    expect(h.timers).toHaveLength(1);
    ws.message(quotesFrame(T0));
    expect(h.timers).toHaveLength(1);
    const armedOnFrame = h.timers[0];
    expect(armedOnFrame).not.toBe(armedOnOpen);
    ws.message('not json');
    ws.message(JSON.stringify({ type: 'quotes', chain: 'mars', ts: T0, payload: [] }));
    expect(h.timers).toEqual([armedOnFrame]);
    ws.message(quotesFrame(T0 + 1000));
    expect(h.timers.map((t) => t.ms)).toEqual([5_000]);
    expect(h.timers[0]).not.toBe(armedOnFrame);
    expect(h.statuses.at(-1)).toBe('open');
  });

  it('waits three tick intervals of the observed cadence, within the floor and the cap', () => {
    // TICK_INTERVAL_MS is configurable up to 60 s; the client learns it from the quotes stream.
    const { h, client } = harness();
    client.start();
    const ws = FakeSocket.instances[0]!;
    ws.open();
    // Cadence unknown: only the cap applies, a slow stream must not flap.
    expect(h.timers.map((t) => t.ms)).toEqual([180_000]);
    ws.message(quotesFrame(T0));
    expect(h.timers.map((t) => t.ms)).toEqual([180_000]);
    ws.message(quotesFrame(T0 + 10_000));
    expect(h.timers.map((t) => t.ms)).toEqual([30_000]);
    ws.message(quotesFrame(T0 + 70_000));
    expect(h.timers.map((t) => t.ms)).toEqual([180_000]);
    // Another chain's first tick after a re-hello says nothing about the cadence.
    ws.message(quotesFrame(T0 + 70_500, 'ethereum'));
    expect(h.timers.map((t) => t.ms)).toEqual([180_000]);
    ws.message(quotesFrame(T0 + 72_500, 'ethereum'));
    expect(h.timers.map((t) => t.ms)).toEqual([15_000]);
  });

  it('stop and a normal close cancel the watchdog; staleAfterMs 0 turns it off', () => {
    const first = harness();
    first.client.start();
    FakeSocket.instances[0]!.open();
    expect(first.h.timers).toHaveLength(1);
    first.client.stop();
    expect(first.h.timers).toEqual([]);

    const second = harness();
    second.client.start();
    const ws = FakeSocket.instances[0]!;
    ws.open();
    ws.drop();
    // Only the reconnect timer is left.
    expect(second.h.timers.map((t) => t.ms)).toEqual([100]);
    second.client.stop();

    const off = harness({ staleAfterMs: 0 });
    off.client.start();
    FakeSocket.instances[0]!.open();
    FakeSocket.instances[0]!.message(quotesFrame(T0));
    expect(off.h.timers).toEqual([]);
    off.client.stop();
  });
});
