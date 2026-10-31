/**
 * Reconnecting WebSocket client for `/ws` (ARCHITECTURE §6). Sends `{ type: 'hello', chain }` on
 * open, validates every frame with `WsEnvelopeSchema`, and reconnects with full-jitter exponential
 * backoff. Dependency-free; the WebSocket constructor, timers and randomness are injectable so the
 * client is unit-tested without a server.
 */
import type { Chain } from '@arb/core';
import type { WsEnvelope } from '@arb/core/wire';
import { WsEnvelopeSchema } from '@arb/core/wire';
import type { ConnectionStatus } from './store.js';

export interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((ev: Event) => void) | null;
  onmessage: ((ev: MessageEvent) => void) | null;
  onclose: ((ev: CloseEvent) => void) | null;
  onerror: ((ev: Event) => void) | null;
}

export type WebSocketCtor = new (url: string) => WebSocketLike;

export const WS_OPEN = 1;

export interface SocketClientOptions {
  url: string;
  getChain: () => Chain;
  onEnvelope: (envelope: WsEnvelope) => void;
  onStatus: (status: ConnectionStatus) => void;
  onError?: (message: string) => void;
  WebSocketImpl?: WebSocketCtor;
  baseDelayMs?: number;
  maxDelayMs?: number;
  random?: () => number;
  schedule?: (fn: () => void, ms: number) => unknown;
  cancel?: (handle: unknown) => void;
}

export interface SocketClient {
  start(): void;
  stop(): void;
  setChain(chain: Chain): void;
  readonly attempts: () => number;
  readonly invalidMessages: () => number;
}

/** WebSocket URL for the page origin: `https://host` → `wss://host/ws`, `http://` → `ws://`. */
export function wsUrlFor(origin: string): string {
  return `${origin.replace(/^http/, 'ws')}/ws`;
}

/** Full-jitter exponential backoff: `random() × min(max, base × 2^attempt)`. */
export function backoffDelay(
  attempt: number,
  baseMs = 500,
  maxMs = 30_000,
  random: () => number = Math.random,
): number {
  const cap = Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt));
  return Math.round(Math.max(0, Math.min(1, random())) * cap);
}

export function createSocketClient(options: SocketClientOptions): SocketClient {
  const WebSocketImpl: WebSocketCtor = options.WebSocketImpl ?? globalThis.WebSocket;
  const schedule = options.schedule ?? ((fn, ms) => globalThis.setTimeout(fn, ms));
  const cancel =
    options.cancel ??
    ((handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>));
  const random = options.random ?? Math.random;
  const baseDelayMs = options.baseDelayMs ?? 500;
  const maxDelayMs = options.maxDelayMs ?? 30_000;

  let socket: WebSocketLike | null = null;
  let started = false;
  let attempts = 0;
  let invalid = 0;
  let timer: unknown = null;

  const reportError = (message: string): void => {
    options.onError?.(message);
  };

  const sendHello = (): void => {
    if (socket !== null && socket.readyState === WS_OPEN) {
      socket.send(JSON.stringify({ type: 'hello', chain: options.getChain() }));
    }
  };

  const scheduleReconnect = (): void => {
    if (!started || timer !== null) return;
    const delay = backoffDelay(attempts, baseDelayMs, maxDelayMs, random);
    attempts += 1;
    options.onStatus('reconnecting');
    timer = schedule(() => {
      timer = null;
      connect();
    }, delay);
  };

  const handleMessage = (ev: MessageEvent): void => {
    const raw: unknown = ev.data;
    if (typeof raw !== 'string') {
      invalid += 1;
      return;
    }
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      invalid += 1;
      if (invalid <= 3) reportError('WebSocket: received a non-JSON frame');
      return;
    }
    const parsed = WsEnvelopeSchema.safeParse(json);
    if (!parsed.success) {
      invalid += 1;
      if (invalid <= 3)
        reportError('WebSocket: received a message that does not match the wire schema');
      return;
    }
    // A valid envelope means the server is alive: start the next backoff from scratch.
    attempts = 0;
    options.onEnvelope(parsed.data);
  };

  const connect = (): void => {
    if (!started) return;
    let ws: WebSocketLike;
    try {
      ws = new WebSocketImpl(options.url);
    } catch (e) {
      reportError(`WebSocket: ${e instanceof Error ? e.message : 'could not open connection'}`);
      scheduleReconnect();
      return;
    }
    socket = ws;
    ws.onopen = () => {
      if (socket !== ws) return;
      options.onStatus('open');
      sendHello();
    };
    ws.onmessage = (ev) => {
      if (socket === ws) handleMessage(ev);
    };
    ws.onerror = () => {
      // The close event that follows drives the reconnect; nothing to do here.
    };
    ws.onclose = () => {
      if (socket !== ws) return;
      socket = null;
      if (started) scheduleReconnect();
    };
  };

  return {
    start: () => {
      if (started) return;
      started = true;
      options.onStatus('connecting');
      connect();
    },
    stop: () => {
      started = false;
      if (timer !== null) {
        cancel(timer);
        timer = null;
      }
      const ws = socket;
      socket = null;
      if (ws !== null) {
        ws.onclose = null;
        try {
          ws.close(1000, 'client stopped');
        } catch {
          // already closed
        }
      }
      options.onStatus('closed');
    },
    setChain: () => {
      sendHello();
    },
    attempts: () => attempts,
    invalidMessages: () => invalid,
  };
}
