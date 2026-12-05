/**
 * WebSocket hub (ARCHITECTURE §6, SECURITY §3.2): `/ws` with a 64 KiB payload cap, no compression,
 * global and per-IP connection caps, a per-connection inbound rate limit, heartbeat ping/pong,
 * an idle timeout for sockets that never say hello, zod-validated client messages, one serialised
 * payload per broadcast and a bounded outbound buffer per client.
 *
 * `socket.close()` only starts the closing handshake, and a peer is free never to answer it. Every
 * socket the hub closes (for cause, at a cap, at shutdown) is therefore tracked until its `close`
 * event and terminated after a grace period; one closed for cause is inert from that moment (no
 * message handling, no log line) and keeps its place in the caps until it is really gone.
 */
import fastifyWebsocket from '@fastify/websocket';
import type { FastifyInstance } from 'fastify';
import type { RawData, WebSocket } from 'ws';
import {
  ClientMessageSchema,
  opportunityToWire,
  paperStateToWire,
  paperTradeToWire,
  type Chain,
  type FeedStatus,
  type OpportunityViewWire,
  type PaperState,
  type PaperTrade,
  type PatternWire,
  type SignalsWire,
  type VenueQuote,
  type WsEnvelope,
} from '@arb/core';
import { safeJsonParse, systemClock, type Clock, type Logger, type TimerHandle } from '@arb/feeds';
import type { Orchestrator } from '../runtime/orchestrator.js';
import type { OpportunityView, TickResult } from '../runtime/chainRuntime.js';

export const WS_PATH = '/ws';
export const WS_MAX_PAYLOAD_BYTES = 64 * 1024;
export const WS_HEARTBEAT_MS = 30_000;
export const WS_HELLO_TIMEOUT_MS = 10_000;
export const WS_INBOUND_PER_SEC = 10;
export const WS_INBOUND_BURST = 20;
export const WS_MAX_BUFFERED_BYTES = 1024 * 1024;
/**
 * A socket closed for cause (abuse, rate limit, hello timeout, cap refusal) that has not finished the
 * close handshake this long after its close frame is terminated.
 */
export const WS_CLOSE_GRACE_MS = 1_000;
/** A client that has not completed the close handshake this long after shutdown is terminated. */
export const WS_SHUTDOWN_GRACE_MS = 1_000;

export const WS_CLOSE = {
  normal: 1000,
  goingAway: 1001,
  unsupportedData: 1003,
  policyViolation: 1008,
  messageTooBig: 1009,
  tryAgainLater: 1013,
} as const;

export interface HubOptions {
  orchestrator: Orchestrator;
  logger: Logger;
  clock?: Clock;
  maxConnections: number;
  maxConnectionsPerIp: number;
  heartbeatMs?: number;
  helloTimeoutMs?: number;
  inboundPerSec?: number;
  inboundBurst?: number;
  maxBufferedBytes?: number;
  closeGraceMs?: number;
}

export interface HubStats {
  /** Sockets counted against the caps: open ones and those closed for cause but not yet gone. */
  connections: number;
  /** Sockets with a close frame sent and a terminate deadline pending (refused ones included). */
  closing: number;
  closedForAbuse: number;
  droppedSlow: number;
  refused: number;
}

interface Client {
  socket: WebSocket;
  ip: string;
  chain: Chain | null;
  hello: boolean;
  /** Closed for cause: no longer handled, still counted until the socket's `close` event. */
  closing: boolean;
  tokens: number;
  lastRefill: number;
  missedPongs: number;
  heartbeat: TimerHandle;
  helloTimer: TimerHandle | null;
}

const WS_OPEN = 1;

export function opportunityViewToWire(view: OpportunityView): OpportunityViewWire {
  return { ...opportunityToWire(view.opportunity), gate: view.gate };
}

function rawToString(data: RawData): string {
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data).toString('utf8');
}

export class Hub {
  private readonly orchestrator: Orchestrator;
  private readonly logger: Logger;
  private readonly clock: Clock;
  private readonly maxConnections: number;
  private readonly maxPerIp: number;
  private readonly heartbeatMs: number;
  private readonly helloTimeoutMs: number;
  private readonly inboundPerSec: number;
  private readonly inboundBurst: number;
  private readonly maxBufferedBytes: number;
  private readonly closeGraceMs: number;
  private readonly clients = new Set<Client>();
  /** Every socket with a close frame sent, with the timer that terminates it. */
  private readonly expiring = new Map<WebSocket, TimerHandle>();
  private readonly perIp = new Map<string, number>();
  private readonly unsubscribe: (() => void)[] = [];
  private closedForAbuse = 0;
  private droppedSlow = 0;
  private refused = 0;
  private closed = false;

  constructor(options: HubOptions) {
    this.orchestrator = options.orchestrator;
    this.logger = options.logger;
    this.clock = options.clock ?? systemClock;
    this.maxConnections = options.maxConnections;
    this.maxPerIp = options.maxConnectionsPerIp;
    this.heartbeatMs = options.heartbeatMs ?? WS_HEARTBEAT_MS;
    this.helloTimeoutMs = options.helloTimeoutMs ?? WS_HELLO_TIMEOUT_MS;
    this.inboundPerSec = options.inboundPerSec ?? WS_INBOUND_PER_SEC;
    this.inboundBurst = options.inboundBurst ?? WS_INBOUND_BURST;
    this.maxBufferedBytes = options.maxBufferedBytes ?? WS_MAX_BUFFERED_BYTES;
    this.closeGraceMs = options.closeGraceMs ?? WS_CLOSE_GRACE_MS;
    this.subscribe();
  }

  get connectionCount(): number {
    return this.clients.size;
  }

  stats(): HubStats {
    return {
      connections: this.clients.size,
      closing: this.expiring.size,
      closedForAbuse: this.closedForAbuse,
      droppedSlow: this.droppedSlow,
      refused: this.refused,
    };
  }

  /** Called by the `/ws` route for every upgraded connection. */
  handleConnection(socket: WebSocket, ip: string): void {
    // A socket that is turned away gets no message listener, so whatever it sends is discarded.
    if (this.closed) {
      this.expire(socket, WS_CLOSE.goingAway, 'shutting down', WS_SHUTDOWN_GRACE_MS);
      return;
    }
    if (this.clients.size >= this.maxConnections) {
      this.refused += 1;
      this.logger.warn({ ip, connections: this.clients.size }, 'ws connection cap reached');
      this.expire(socket, WS_CLOSE.tryAgainLater, 'too many connections', this.closeGraceMs);
      return;
    }
    const ipCount = this.perIp.get(ip) ?? 0;
    if (ipCount >= this.maxPerIp) {
      this.refused += 1;
      this.logger.warn({ ip, connections: ipCount }, 'ws per-ip cap reached');
      this.expire(
        socket,
        WS_CLOSE.policyViolation,
        'too many connections from this address',
        this.closeGraceMs,
      );
      return;
    }
    const now = this.clock.now();
    const client: Client = {
      socket,
      ip,
      chain: null,
      hello: false,
      closing: false,
      tokens: this.inboundBurst,
      lastRefill: now,
      missedPongs: 0,
      heartbeat: this.clock.setInterval(() => {
        this.beat(client);
      }, this.heartbeatMs),
      helloTimer: null,
    };
    client.helloTimer = this.clock.setTimeout(() => {
      client.helloTimer = null;
      if (!client.hello) this.abuse(client, WS_CLOSE.policyViolation, 'hello expected');
    }, this.helloTimeoutMs);
    this.clients.add(client);
    this.perIp.set(ip, ipCount + 1);
    socket.on('message', (data, isBinary) => {
      this.onMessage(client, data, isBinary);
    });
    socket.on('pong', () => {
      client.missedPongs = 0;
    });
    socket.on('close', () => {
      this.drop(client);
    });
    socket.on('error', (error) => {
      this.logger.debug({ ip, err: error.message }, 'ws socket error');
      this.drop(client);
    });
    this.logger.debug({ ip, connections: this.clients.size }, 'ws client connected');
  }

  /** Sends one pre-serialised envelope to every client viewing `chain` (null = everyone). */
  broadcast(envelope: WsEnvelope, chain: Chain | null): number {
    if (this.clients.size === 0) return 0;
    const text = JSON.stringify(envelope);
    let sent = 0;
    for (const client of this.clients) {
      if (chain !== null && this.chainOf(client) !== chain) continue;
      if (this.send(client, text)) sent += 1;
    }
    return sent;
  }

  /** Full state of one chain for a client that just said hello. */
  snapshot(chain: Chain): WsEnvelope {
    const runtime = this.orchestrator.runtime(chain);
    return {
      type: 'snapshot',
      chain,
      ts: this.clock.now(),
      payload: {
        quotes: runtime.quotes(),
        opportunities: runtime.opportunities().map(opportunityViewToWire),
        paperState: paperStateToWire(runtime.paperState()),
        feeds: runtime.feedStatuses(),
        patterns: this.orchestrator.patterns.list(chain),
        signals: runtime.signals(),
      },
    };
  }

  /**
   * Closes every socket (server shutdown) and detaches from the runtimes. Clients get a 1001 close
   * frame; one that does not answer within the grace period is terminated so the HTTP server's own
   * close (which waits for every connection to end) cannot hang on a stuck peer. Sockets already
   * closed for cause or refused at a cap keep the (shorter or equal) deadline they already have.
   */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const fn of this.unsubscribe) fn();
    this.unsubscribe.length = 0;
    for (const client of [...this.clients]) {
      this.clearTimers(client);
      client.closing = true;
      this.expire(client.socket, WS_CLOSE.goingAway, 'server shutting down', WS_SHUTDOWN_GRACE_MS);
    }
    this.clients.clear();
    this.perIp.clear();
  }

  // ---- internals ----

  private subscribe(): void {
    const o = this.orchestrator;
    for (const chain of ['solana', 'ethereum'] as const) {
      const rt = o.runtime(chain);
      this.unsubscribe.push(
        rt.on('tick', (t) => {
          this.onTick(t);
        }),
        rt.on('trade', (t) => {
          this.broadcast(this.tradeEnvelope(chain, t), chain);
        }),
        rt.on('paper_state', (s) => {
          this.broadcast(this.paperStateEnvelope(chain, s), chain);
        }),
        rt.on('feed_status', (s) => {
          this.broadcast(this.feedStatusEnvelope(chain, s), chain);
        }),
        rt.on('signals', (s) => {
          this.broadcast(this.signalsEnvelope(chain, s), chain);
        }),
      );
    }
    this.unsubscribe.push(
      o.on('patterns', ({ chain, patterns }) => {
        this.broadcast(this.patternsEnvelope(chain, patterns), chain);
      }),
      o.on('chain_changed', ({ chain }) => {
        this.broadcast(
          { type: 'chain_changed', chain, ts: this.clock.now(), payload: { chain } },
          null,
        );
      }),
    );
  }

  /** Quotes and opportunities go out once per tick (coalesced), serialised once each. */
  private onTick(tick: TickResult): void {
    if (this.clients.size === 0) return;
    this.broadcast(this.quotesEnvelope(tick.chain, tick.ts, tick.quotes), tick.chain);
    this.broadcast(this.opportunitiesEnvelope(tick.chain, tick.ts, tick.opportunities), tick.chain);
  }

  private quotesEnvelope(chain: Chain, ts: number, quotes: VenueQuote[]): WsEnvelope {
    return { type: 'quotes', chain, ts, payload: quotes };
  }

  private opportunitiesEnvelope(chain: Chain, ts: number, views: OpportunityView[]): WsEnvelope {
    return { type: 'opportunities', chain, ts, payload: views.map(opportunityViewToWire) };
  }

  private tradeEnvelope(chain: Chain, trade: PaperTrade): WsEnvelope {
    return { type: 'trade', chain, ts: trade.settledTs, payload: paperTradeToWire(trade) };
  }

  private paperStateEnvelope(chain: Chain, state: PaperState): WsEnvelope {
    return { type: 'paper_state', chain, ts: this.clock.now(), payload: paperStateToWire(state) };
  }

  private feedStatusEnvelope(chain: Chain, statuses: FeedStatus[]): WsEnvelope {
    return { type: 'feed_status', chain, ts: this.clock.now(), payload: statuses };
  }

  private signalsEnvelope(chain: Chain, signals: SignalsWire): WsEnvelope {
    return { type: 'signals', chain, ts: this.clock.now(), payload: signals };
  }

  private patternsEnvelope(chain: Chain, patterns: PatternWire[]): WsEnvelope {
    return { type: 'patterns', chain, ts: this.clock.now(), payload: patterns };
  }

  private chainOf(client: Client): Chain {
    return client.chain ?? this.orchestrator.activeChain();
  }

  private send(client: Client, text: string): boolean {
    const socket = client.socket;
    if (socket.readyState !== WS_OPEN) return false;
    if (socket.bufferedAmount > this.maxBufferedBytes) {
      // Slow consumer: dropping it protects every other client (SECURITY §3.2).
      this.droppedSlow += 1;
      this.logger.warn(
        { ip: client.ip, buffered: socket.bufferedAmount },
        'ws slow consumer dropped',
      );
      socket.terminate();
      this.drop(client);
      return false;
    }
    socket.send(text);
    return true;
  }

  private onMessage(client: Client, data: RawData, isBinary: boolean): void {
    // Frames that arrive after the close frame went out (same chunk, or a peer that ignores it).
    if (client.closing) return;
    if (!this.takeToken(client)) {
      this.abuse(client, WS_CLOSE.policyViolation, 'rate limit exceeded');
      return;
    }
    if (isBinary) {
      this.abuse(client, WS_CLOSE.unsupportedData, 'text frames only');
      return;
    }
    let json: unknown;
    try {
      json = safeJsonParse(rawToString(data));
    } catch {
      this.abuse(client, WS_CLOSE.unsupportedData, 'invalid json');
      return;
    }
    const parsed = ClientMessageSchema.strict().safeParse(json);
    if (!parsed.success) {
      this.abuse(client, WS_CLOSE.unsupportedData, 'invalid message');
      return;
    }
    client.hello = true;
    if (client.helloTimer !== null) {
      this.clock.clearTimeout(client.helloTimer);
      client.helloTimer = null;
    }
    client.chain = parsed.data.chain ?? null;
    this.send(client, JSON.stringify(this.snapshot(this.chainOf(client))));
  }

  /** Token bucket: `inboundBurst` tokens, refilled at `inboundPerSec`. */
  private takeToken(client: Client): boolean {
    const now = this.clock.now();
    const elapsedSec = Math.max(0, now - client.lastRefill) / 1000;
    client.tokens = Math.min(this.inboundBurst, client.tokens + elapsedSec * this.inboundPerSec);
    client.lastRefill = now;
    if (client.tokens < 1) return false;
    client.tokens -= 1;
    return true;
  }

  private beat(client: Client): void {
    const socket = client.socket;
    if (socket.readyState !== WS_OPEN) return;
    if (client.missedPongs >= 2) {
      this.logger.debug({ ip: client.ip }, 'ws heartbeat missed twice; terminating');
      socket.terminate();
      this.drop(client);
      return;
    }
    client.missedPongs += 1;
    socket.ping();
  }

  /**
   * Closes a client for cause, once. From here on the socket is inert: its timers are cleared, its
   * messages are no longer listened to, and nothing more is counted or logged for it. It stays in
   * `clients` and `perIp` (so it still occupies its slot in both caps) until its `close` event,
   * which the terminate deadline guarantees.
   */
  private abuse(client: Client, code: number, reason: string): void {
    if (client.closing) return;
    client.closing = true;
    this.closedForAbuse += 1;
    this.logger.warn({ ip: client.ip, reason }, 'ws client closed');
    this.clearTimers(client);
    client.socket.removeAllListeners('message');
    this.expire(client.socket, code, reason, this.closeGraceMs);
  }

  /**
   * Sends a close frame and arms the deadline after which the socket is destroyed whether or not
   * the peer answered. Works for any upgraded socket, including one that never became a client.
   */
  private expire(socket: WebSocket, code: number, reason: string, graceMs: number): void {
    if (this.expiring.has(socket)) return;
    try {
      socket.close(code, reason);
    } catch {
      socket.terminate();
      return;
    }
    const timer = this.clock.setTimeout(() => {
      this.expiring.delete(socket);
      socket.terminate();
    }, graceMs);
    this.expiring.set(socket, timer);
    socket.once('close', () => {
      const pending = this.expiring.get(socket);
      if (pending === undefined) return;
      this.clock.clearTimeout(pending);
      this.expiring.delete(socket);
    });
  }

  private clearTimers(client: Client): void {
    this.clock.clearInterval(client.heartbeat);
    if (client.helloTimer !== null) {
      this.clock.clearTimeout(client.helloTimer);
      client.helloTimer = null;
    }
  }

  private drop(client: Client): void {
    if (!this.clients.delete(client)) return;
    this.clearTimers(client);
    const count = (this.perIp.get(client.ip) ?? 1) - 1;
    if (count <= 0) this.perIp.delete(client.ip);
    else this.perIp.set(client.ip, count);
  }
}

/**
 * Registers `@fastify/websocket` and the `/ws` route. The hub closes its sockets in a `preClose`
 * hook: Fastify closes the HTTP server before the `onClose` hooks run, and that close waits for
 * every upgraded connection to end. Every upgraded socket is covered: clients get 1001 and the
 * shutdown grace, sockets already closed for cause or refused at a cap keep their own deadline,
 * and one that is upgraded while the server is closing is refused with a deadline as well.
 */
export async function registerHub(app: FastifyInstance, options: HubOptions): Promise<Hub> {
  const hub = new Hub(options);
  await app.register(fastifyWebsocket, {
    options: { maxPayload: WS_MAX_PAYLOAD_BYTES, perMessageDeflate: false, clientTracking: false },
  });
  app.get(WS_PATH, { websocket: true }, (socket, request) => {
    hub.handleConnection(socket, request.ip);
  });
  app.addHook('preClose', (done) => {
    hub.close();
    done();
  });
  return hub;
}
