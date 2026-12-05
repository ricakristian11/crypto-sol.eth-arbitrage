/**
 * Reconnecting WebSocket client for `/ws` (ARCHITECTURE §6). Sends `{ type: 'hello', chain }` on
 * open, validates every frame with `WsEnvelopeSchema`, and reconnects with full-jitter exponential
 * backoff. A staleness watchdog closes a socket that stops delivering envelopes (see
 * `staleAfterMs`). Dependency-free; the WebSocket constructor, timers and randomness are injectable
 * so the client is unit-tested without a server.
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

/** The watchdog waits this many tick intervals of silence before it declares the socket dead. */
export const STALE_TICKS = 3;
export const DEFAULT_STALE_AFTER_MS = 15_000;
/** 3 × the largest configurable `TICK_INTERVAL_MS` (60 s): no healthy stream is silent this long. */
export const DEFAULT_MAX_STALE_AFTER_MS = 180_000;
/** Close code (application range) the client uses when it gives up on a silent socket. */
export const WS_CLOSE_STALE = 4000;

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
  /**
   * Staleness watchdog. A browser cannot see the server's pings, and a half-open connection
   * (laptop sleep, network change, a proxy that drops an idle flow without a FIN) produces no
   * close event for a long time: the status would stay `open`, REST polling would stay off and
   * every panel would show frozen data. The server sends `quotes` on every tick, so silence is
   * the signal: when no valid envelope arrives for `STALE_TICKS` tick intervals the socket is
   * closed and the normal reconnect starts (status `reconnecting`, polling takes over).
   *
   * The tick interval is not in the wire contract, so it is learned from the timestamps of
   * consecutive `quotes` envelopes. The wait is `STALE_TICKS` × that interval, never below
   * `staleAfterMs` (default 15 s) and never above `maxStaleAfterMs` (default 180 s, which is also
   * used until two ticks have been seen, so a slow stream is never cut by mistake).
   * `staleAfterMs: 0` turns the watchdog off.
   */
  staleAfterMs?: number;
  maxStaleAfterMs?: number;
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
  const staleAfterMs = options.staleAfterMs ?? DEFAULT_STALE_AFTER_MS;
  const maxStaleAfterMs = Math.max(
    staleAfterMs,
    options.maxStaleAfterMs ?? DEFAULT_MAX_STALE_AFTER_MS,
  );

  let socket: WebSocketLike | null = null;
  let started = false;
  let attempts = 0;
  let invalid = 0;
  let timer: unknown = null;
  let watchdog: unknown = null;
  /** Tick interval learned from the `quotes` stream (server time), null until two ticks arrived. */
  let tickMs: number | null = null;
  let lastQuotes: { chain: Chain; ts: number } | null = null;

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

  const disarmWatchdog = (): void => {
    if (watchdog !== null) {
      cancel(watchdog);
      watchdog = null;
    }
  };

  /** (Re)start the silence timer for `ws`; called on open and after every valid envelope. */
  const armWatchdog = (ws: WebSocketLike): void => {
    disarmWatchdog();
    if (staleAfterMs <= 0) return;
    const wait =
      tickMs === null
        ? maxStaleAfterMs
        : Math.min(maxStaleAfterMs, Math.max(staleAfterMs, STALE_TICKS * tickMs));
    watchdog = schedule(() => {
      watchdog = null;
      if (socket !== ws) return;
      // Silent for too long: drop it without waiting for a close event that may never come.
      socket = null;
      ws.onclose = null;
      try {
        ws.close(WS_CLOSE_STALE, 'no data');
      } catch {
        // already closed
      }
      scheduleReconnect();
    }, wait);
  };

  /** Learn the tick interval from two consecutive `quotes` envelopes of the same chain. */
  const observeCadence = (envelope: WsEnvelope): void => {
    if (envelope.type !== 'quotes') return;
    if (lastQuotes?.chain === envelope.chain && envelope.ts > lastQuotes.ts) {
      tickMs = envelope.ts - lastQuotes.ts;
    }
    lastQuotes = { chain: envelope.chain, ts: envelope.ts };
  };

  const handleMessage = (ws: WebSocketLike, ev: MessageEvent): void => {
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
    observeCadence(parsed.data);
    armWatchdog(ws);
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
      // The gap to the previous connection's last tick says nothing about the cadence.
      lastQuotes = null;
      armWatchdog(ws);
      options.onStatus('open');
      sendHello();
    };
    ws.onmessage = (ev) => {
      if (socket === ws) handleMessage(ws, ev);
    };
    ws.onerror = () => {
      // The close event that follows drives the reconnect; nothing to do here.
    };
    ws.onclose = () => {
      if (socket !== ws) return;
      socket = null;
      disarmWatchdog();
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
      disarmWatchdog();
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
