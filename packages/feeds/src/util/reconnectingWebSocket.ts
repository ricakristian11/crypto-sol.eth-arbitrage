import WebSocket, { type ClientOptions, type RawData } from 'ws';
import { errorMessage } from '../errors.js';
import {
  noopLogger,
  systemClock,
  type Clock,
  type Logger,
  type RandomFn,
  type TimerHandle,
} from '../types.js';
import { RateLimiter } from './rateLimiter.js';
import { DEFAULT_BACKOFF_BASE_MS, DEFAULT_BACKOFF_CAP_MS, fullJitterDelayMs } from './retry.js';

export const WS_STATES = ['idle', 'connecting', 'open', 'closed', 'stopped'] as const;
export type WsState = (typeof WS_STATES)[number];

export interface WsStatusEvent {
  state: WsState;
  url: string;
  /** Consecutive reconnect attempts since the last stable connection. */
  retries: number;
  reason?: string;
  code?: number;
}

/** Injected by tests to point at a loopback server; production always uses `ws` (never the global). */
export type SocketFactory = (url: string, options: ClientOptions) => WebSocket;

export interface WsKeepalive {
  intervalMs: number;
  message: string;
}

export interface ReconnectingWebSocketOptions {
  url: string;
  onMessage: (text: string) => void;
  /** Resubscribe hook: called on every (re)connect once the socket is open. */
  onOpen?: (socket: ReconnectingWebSocket) => void;
  onStatus?: (event: WsStatusEvent) => void;
  clock?: Clock;
  logger?: Logger;
  random?: RandomFn;
  createSocket?: SocketFactory;
  maxPayloadBytes?: number;
  handshakeTimeoutMs?: number;
  /** terminate() when nothing (message, ping, pong) arrived for this long; 0 disables. */
  heartbeatTimeoutMs?: number;
  heartbeatCheckMs?: number;
  /** Protocol-level ping cadence; 0 disables. */
  pingIntervalMs?: number;
  /** Application-level keepalive text (Kraken `{"method":"ping"}`). */
  keepalive?: WsKeepalive;
  backoffBaseMs?: number;
  backoffCapMs?: number;
  /** A connection that lived this long resets the backoff. */
  backoffResetAfterMs?: number;
  /** Proactive reconnect before the server's connection limit (Binance 24 h); 0 disables. */
  maxConnectionAgeMs?: number;
  /** Outbound message throttle (Binance 5/s, Coinbase 8/s); 0 = unthrottled. */
  maxOutboundPerSec?: number;
  /** Grace period for a clean close before terminate(). */
  closeGraceMs?: number;
}

export const DEFAULT_WS_MAX_PAYLOAD_BYTES = 1_048_576;
export const DEFAULT_WS_HANDSHAKE_TIMEOUT_MS = 10_000;
export const DEFAULT_WS_HEARTBEAT_TIMEOUT_MS = 30_000;
export const DEFAULT_WS_BACKOFF_RESET_MS = 30_000;
export const DEFAULT_WS_CLOSE_GRACE_MS = 2_000;

export interface WsStats {
  connects: number;
  messages: number;
  handlerErrors: number;
  sendsDropped: number;
}

function rawToText(data: RawData): string {
  if (typeof data === 'string') return data;
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  return Buffer.from(data).toString('utf8');
}

const defaultFactory: SocketFactory = (url, options) => new WebSocket(url, options);

/**
 * Wraps a `ws` client with: 1 MiB maxPayload + handshake timeout, heartbeat watchdog that
 * terminate()s a silent socket, full-jitter reconnect (reset after a stable period), a resubscribe
 * hook, an outbound throttle and a proactive reconnect before a maximum connection age
 * (ARCHITECTURE §4, SECURITY §3.3). All timing goes through the injected Clock.
 */
export class ReconnectingWebSocket {
  readonly url: string;
  readonly stats: WsStats = { connects: 0, messages: 0, handlerErrors: 0, sendsDropped: 0 };
  private readonly clock: Clock;
  private readonly logger: Logger;
  private readonly random: RandomFn;
  private readonly createSocket: SocketFactory;
  private readonly limiter: RateLimiter | null;
  private socket: WebSocket | null = null;
  private running = false;
  private stateValue: WsState = 'idle';
  private retries = 0;
  private openedAt: number | null = null;
  private lastInbound = 0;
  private closeReason: string | undefined;
  private connectionTimers: TimerHandle[] = [];
  private reconnectTimer: TimerHandle | null = null;
  private graceTimer: TimerHandle | null = null;
  private drainTimer: TimerHandle | null = null;
  private outbound: string[] = [];
  private stopWaiters: (() => void)[] = [];

  constructor(private readonly options: ReconnectingWebSocketOptions) {
    this.url = options.url;
    this.clock = options.clock ?? systemClock;
    this.logger = options.logger ?? noopLogger;
    this.random = options.random ?? Math.random;
    this.createSocket = options.createSocket ?? defaultFactory;
    const perSec = options.maxOutboundPerSec ?? 0;
    this.limiter = perSec > 0 ? new RateLimiter(perSec, Math.max(1, perSec), this.clock) : null;
  }

  get state(): WsState {
    return this.stateValue;
  }

  get consecutiveRetries(): number {
    return this.retries;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.retries = 0;
    this.connect();
  }

  /** Closes the socket and resolves once it is fully closed. Idempotent. */
  stop(): Promise<void> {
    this.running = false;
    if (this.reconnectTimer !== null) {
      this.clock.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const socket = this.socket;
    if (socket === null) {
      this.setState('stopped', 'stop');
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.stopWaiters.push(resolve);
      this.beginClose(socket, 'stop');
    });
  }

  /** Queues `text` (throttled when configured). Returns false when the socket is not open. */
  send(text: string): boolean {
    if (this.stateValue !== 'open' || this.socket === null) {
      this.stats.sendsDropped += 1;
      return false;
    }
    if (this.limiter === null) {
      this.rawSend(this.socket, text);
      return true;
    }
    this.outbound.push(text);
    this.drain();
    return true;
  }

  /** Drops the current connection immediately; the reconnect policy takes over. */
  reconnectNow(reason: string): void {
    if (this.socket !== null) {
      this.closeReason = reason;
      this.socket.terminate();
    }
  }

  private connect(): void {
    if (!this.running) return;
    this.reconnectTimer = null;
    this.closeReason = undefined;
    this.setState('connecting');
    let ws: WebSocket;
    try {
      ws = this.createSocket(this.url, {
        maxPayload: this.options.maxPayloadBytes ?? DEFAULT_WS_MAX_PAYLOAD_BYTES,
        handshakeTimeout: this.options.handshakeTimeoutMs ?? DEFAULT_WS_HANDSHAKE_TIMEOUT_MS,
        perMessageDeflate: false,
      });
    } catch (error) {
      this.logger.warn({ url: this.url, err: errorMessage(error) }, 'websocket create failed');
      this.scheduleReconnect(errorMessage(error), undefined);
      return;
    }
    this.socket = ws;
    this.stats.connects += 1;
    ws.on('open', () => {
      this.handleOpen(ws);
    });
    ws.on('message', (data) => {
      this.handleMessage(ws, data);
    });
    ws.on('ping', () => {
      this.touch(ws);
    });
    ws.on('pong', () => {
      this.touch(ws);
    });
    ws.on('error', (error) => {
      if (ws !== this.socket) return;
      this.logger.warn({ url: this.url, err: errorMessage(error) }, 'websocket error');
    });
    ws.on('close', (code, reason) => {
      this.handleClose(ws, code, reason.toString('utf8'));
    });
  }

  private touch(ws: WebSocket): void {
    if (ws === this.socket) this.lastInbound = this.clock.now();
  }

  private handleOpen(ws: WebSocket): void {
    if (ws !== this.socket) return;
    const now = this.clock.now();
    this.openedAt = now;
    this.lastInbound = now;
    this.setState('open');
    this.armConnectionTimers(ws);
    try {
      this.options.onOpen?.(this);
    } catch (error) {
      this.stats.handlerErrors += 1;
      this.logger.error({ url: this.url, err: errorMessage(error) }, 'onOpen handler threw');
    }
  }

  private armConnectionTimers(ws: WebSocket): void {
    const heartbeatTimeout = this.options.heartbeatTimeoutMs ?? DEFAULT_WS_HEARTBEAT_TIMEOUT_MS;
    if (heartbeatTimeout > 0) {
      const check =
        this.options.heartbeatCheckMs ?? Math.max(250, Math.floor(heartbeatTimeout / 4));
      this.connectionTimers.push(
        this.clock.setInterval(() => {
          if (ws !== this.socket) return;
          const silence = this.clock.now() - this.lastInbound;
          if (silence > heartbeatTimeout) {
            this.logger.warn(
              { url: this.url, silenceMs: silence },
              'heartbeat timeout, terminating',
            );
            this.closeReason = 'heartbeat-timeout';
            ws.terminate();
          }
        }, check),
      );
    }
    const pingInterval = this.options.pingIntervalMs ?? 0;
    if (pingInterval > 0) {
      this.connectionTimers.push(
        this.clock.setInterval(() => {
          if (ws === this.socket && ws.readyState === WebSocket.OPEN) ws.ping();
        }, pingInterval),
      );
    }
    const keepalive = this.options.keepalive;
    if (keepalive !== undefined && keepalive.intervalMs > 0) {
      this.connectionTimers.push(
        this.clock.setInterval(() => {
          if (ws === this.socket) this.send(keepalive.message);
        }, keepalive.intervalMs),
      );
    }
    const maxAge = this.options.maxConnectionAgeMs ?? 0;
    if (maxAge > 0) {
      this.connectionTimers.push(
        this.clock.setTimeout(() => {
          if (ws !== this.socket) return;
          this.logger.info({ url: this.url, ageMs: maxAge }, 'max connection age, reconnecting');
          this.beginClose(ws, 'max-age');
        }, maxAge),
      );
    }
  }

  private beginClose(ws: WebSocket, reason: string): void {
    this.closeReason = reason;
    if (ws.readyState === WebSocket.OPEN) {
      ws.close(1000, reason);
      const grace = this.options.closeGraceMs ?? DEFAULT_WS_CLOSE_GRACE_MS;
      this.graceTimer = this.clock.setTimeout(() => {
        this.graceTimer = null;
        if (ws === this.socket) ws.terminate();
      }, grace);
    } else {
      ws.terminate();
    }
  }

  private handleMessage(ws: WebSocket, data: RawData): void {
    if (ws !== this.socket) return;
    this.lastInbound = this.clock.now();
    this.stats.messages += 1;
    try {
      this.options.onMessage(rawToText(data));
    } catch (error) {
      this.stats.handlerErrors += 1;
      this.logger.error({ url: this.url, err: errorMessage(error) }, 'onMessage handler threw');
    }
  }

  private handleClose(ws: WebSocket, code: number, reasonText: string): void {
    if (ws !== this.socket) return;
    this.clearConnectionTimers();
    this.socket = null;
    this.outbound = [];
    const now = this.clock.now();
    const resetAfter = this.options.backoffResetAfterMs ?? DEFAULT_WS_BACKOFF_RESET_MS;
    const stable = this.openedAt !== null && now - this.openedAt >= resetAfter;
    if (stable) this.retries = 0;
    this.openedAt = null;
    const reason = this.closeReason ?? (reasonText !== '' ? reasonText : `code ${String(code)}`);
    this.closeReason = undefined;
    if (!this.running) {
      this.setState('stopped', reason, code);
      const waiters = this.stopWaiters;
      this.stopWaiters = [];
      for (const resolve of waiters) resolve();
      return;
    }
    this.scheduleReconnect(reason, code);
  }

  private scheduleReconnect(reason: string, code: number | undefined): void {
    this.setState('closed', reason, code);
    const delayMs = fullJitterDelayMs(
      this.retries,
      this.options.backoffBaseMs ?? DEFAULT_BACKOFF_BASE_MS,
      this.options.backoffCapMs ?? DEFAULT_BACKOFF_CAP_MS,
      this.random,
    );
    this.retries += 1;
    this.logger.info(
      { url: this.url, reason, delayMs, retries: this.retries },
      'websocket closed, reconnecting',
    );
    this.reconnectTimer = this.clock.setTimeout(() => {
      this.connect();
    }, delayMs);
  }

  private clearConnectionTimers(): void {
    for (const handle of this.connectionTimers) {
      this.clock.clearTimeout(handle);
      this.clock.clearInterval(handle);
    }
    this.connectionTimers = [];
    if (this.graceTimer !== null) {
      this.clock.clearTimeout(this.graceTimer);
      this.graceTimer = null;
    }
    if (this.drainTimer !== null) {
      this.clock.clearTimeout(this.drainTimer);
      this.drainTimer = null;
    }
  }

  private drain(): void {
    const socket = this.socket;
    const limiter = this.limiter;
    if (socket === null || limiter === null || this.stateValue !== 'open') return;
    while (this.outbound.length > 0 && limiter.tryAcquire()) {
      const next = this.outbound.shift();
      if (next !== undefined) this.rawSend(socket, next);
    }
    if (this.outbound.length > 0 && this.drainTimer === null) {
      this.drainTimer = this.clock.setTimeout(() => {
        this.drainTimer = null;
        this.drain();
      }, limiter.waitMs());
    }
  }

  private rawSend(socket: WebSocket, text: string): void {
    socket.send(text, (error) => {
      // Node's stream callbacks pass null on success; only an Error is a failed send.
      if (error instanceof Error) {
        this.stats.sendsDropped += 1;
        this.logger.warn({ url: this.url, err: errorMessage(error) }, 'websocket send failed');
      }
    });
  }

  private setState(state: WsState, reason?: string, code?: number): void {
    this.stateValue = state;
    const event: WsStatusEvent = { state, url: this.url, retries: this.retries };
    if (reason !== undefined) event.reason = reason;
    if (code !== undefined) event.code = code;
    try {
      this.options.onStatus?.(event);
    } catch (error) {
      this.stats.handlerErrors += 1;
      this.logger.error({ url: this.url, err: errorMessage(error) }, 'onStatus handler threw');
    }
  }
}
