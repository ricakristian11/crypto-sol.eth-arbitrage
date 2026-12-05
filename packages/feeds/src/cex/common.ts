import {
  CEX_TAKER_FEE_BPS,
  CHAINS,
  MoneyError,
  pairForChain,
  quoteFromCexTick,
  type CexDepth,
  type CexVenueId,
  type Chain,
  type FeedHealth,
  type FeedStatus,
  type VenueQuote,
} from '@arb/core';
import { FeedConfigError, FeedSubscriptionError, errorMessage } from '../errors.js';
import {
  noopLogger,
  systemClock,
  type Clock,
  type FeedAdapter,
  type FeedSink,
  type Logger,
  type RandomFn,
} from '../types.js';
import { assertAllowedUrl, type FetchLike } from '../util/fetchJson.js';
import {
  ReconnectingWebSocket,
  type ReconnectingWebSocketOptions,
  type SocketFactory,
  type WsStatusEvent,
} from '../util/reconnectingWebSocket.js';

/** Top-of-book depth assumed for a CEX when the deployment does not configure one (ARCHITECTURE §3.3). */
export const DEFAULT_CEX_DEPTH: CexDepth = { topOfBookUsd: 50_000, slippageBpsPer10k: 3 };

/** One best-bid/ask observation decoded from an exchange frame. */
export interface CexTickEvent {
  chain: Chain;
  symbol: string;
  bid: number;
  ask: number;
  last?: number;
}

export interface CexFeedOptions {
  /** Notional (USD) the effective buy/sell prices are computed for. */
  notionalUsd: number;
  /** Chains served by this connection (default both). The subscription always covers both symbols. */
  chains?: readonly Chain[];
  depth?: CexDepth;
  /** Override of the base-tier taker fee in bps (core `CEX_TAKER_FEE_BPS`). */
  takerFeeBps?: number;
  /** USDT/USD (or USD/USDC) basis applied to every price, in bps (ADR-0003). Default 0. */
  quoteBasisBps?: number;
  /** Override of the WebSocket URL; must be `wss:` and on the protocol's host allow-list. */
  url?: string;
  logger?: Logger;
  clock?: Clock;
  random?: RandomFn;
  createSocket?: SocketFactory;
  fetch?: FetchLike;
  heartbeatTimeoutMs?: number;
  handshakeTimeoutMs?: number;
  backoffBaseMs?: number;
  backoffCapMs?: number;
}

export type CexSocketOptions = Pick<
  ReconnectingWebSocketOptions,
  'maxConnectionAgeMs' | 'keepalive' | 'maxOutboundPerSec' | 'pingIntervalMs'
>;

/** Exchange-specific grammar. The shared {@link CexFeed} owns the connection and the quote building. */
export interface CexProtocol {
  readonly venue: CexVenueId;
  readonly allowedHosts: readonly string[];
  /** Picks the WebSocket URL (Binance probes for HTTP 451 here). */
  resolveUrl(): Promise<string>;
  /** Frames to send after every (re)connect. */
  subscribeMessages(): readonly string[];
  /**
   * Decodes one frame; [] for known non-ticker frames. Throws FeedParseError for unknown shapes and
   * FeedSubscriptionError when the exchange refused a subscription (never an acknowledgement).
   */
  parse(text: string): readonly CexTickEvent[];
  socketOptions(): CexSocketOptions;
}

export interface CexFeedStats {
  frames: number;
  quotes: number;
  /** Frames or ticks dropped on purpose: unknown symbols, chains nobody listens to, invalid levels. */
  ignored: number;
  parseErrors: number;
  /** Subscription requests the exchange refused. */
  rejections: number;
}

interface MappedStatus {
  health: FeedHealth;
  message: string;
}

function mapWsStatus(event: WsStatusEvent): MappedStatus | null {
  switch (event.state) {
    case 'idle':
      return null;
    case 'connecting':
      return { health: 'down', message: 'connecting' };
    case 'open':
      return { health: 'live', message: 'connected' };
    case 'closed':
      return { health: 'down', message: `closed: ${event.reason ?? 'unknown'}` };
    case 'stopped':
      return { health: 'down', message: 'stopped' };
  }
}

/**
 * One WebSocket connection to an exchange, serving one FeedAdapter view per chain (ARCHITECTURE §4:
 * SOLUSDT → solana, ETHUSDT → ethereum). The connection starts with the first view and stops with
 * the last one. Every frame goes through the protocol's zod schema; unexpected shapes are counted and
 * ignored (SECURITY §3.3). Quotes are built with core `quoteFromCexTick` (buy at ask, sell at bid,
 * taker fee, configurable depth).
 */
export class CexFeed {
  readonly venue: CexVenueId;
  readonly stats: CexFeedStats = {
    frames: 0,
    quotes: 0,
    ignored: 0,
    parseErrors: 0,
    rejections: 0,
  };
  private readonly chains: readonly Chain[];
  private readonly logger: Logger;
  private readonly clock: Clock;
  private readonly takerFeeBps: number;
  private readonly depth: CexDepth;
  private readonly basisFactor: number;
  private readonly sinks = new Map<Chain, FeedSink>();
  private readonly lastTs = new Map<Chain, number>();
  /** Chains whose subscription the exchange refused on the current connection. */
  private readonly rejected = new Set<Chain>();
  private socket: ReconnectingWebSocket | null = null;
  private starting: Promise<void> | null = null;
  private stopping: Promise<void> | null = null;

  constructor(
    private readonly protocol: CexProtocol,
    private readonly options: CexFeedOptions,
  ) {
    this.venue = protocol.venue;
    if (!Number.isFinite(options.notionalUsd) || options.notionalUsd <= 0) {
      throw new FeedConfigError('notionalUsd must be a positive number');
    }
    this.chains = options.chains ?? CHAINS;
    if (this.chains.length === 0) throw new FeedConfigError('at least one chain is required');
    this.takerFeeBps = options.takerFeeBps ?? CEX_TAKER_FEE_BPS[protocol.venue];
    if (!Number.isFinite(this.takerFeeBps) || this.takerFeeBps < 0 || this.takerFeeBps >= 10_000) {
      throw new FeedConfigError('takerFeeBps must be in [0, 10000)');
    }
    const basis = options.quoteBasisBps ?? 0;
    if (!Number.isFinite(basis) || Math.abs(basis) >= 10_000) {
      throw new FeedConfigError('quoteBasisBps must be a finite number below 10000 in magnitude');
    }
    this.basisFactor = 1 + basis / 10_000;
    this.depth = options.depth ?? DEFAULT_CEX_DEPTH;
    this.logger = options.logger ?? noopLogger;
    this.clock = options.clock ?? systemClock;
    if (options.url !== undefined) assertAllowedUrl(options.url, protocol.allowedHosts, ['wss:']);
  }

  /** FeedAdapter view for one chain; the manager of that chain starts and stops it. */
  adapterFor(chain: Chain): FeedAdapter {
    if (!this.chains.includes(chain)) {
      throw new FeedConfigError(`${this.venue} feed is not configured for chain '${chain}'`);
    }
    return {
      id: this.venue,
      chain,
      kind: 'cex',
      venues: [this.venue],
      start: (sink) => this.attach(chain, sink),
      stop: () => this.detach(chain),
    };
  }

  get connected(): boolean {
    return this.socket?.state === 'open';
  }

  get url(): string | null {
    return this.socket?.url ?? null;
  }

  private async attach(chain: Chain, sink: FeedSink): Promise<void> {
    this.sinks.set(chain, sink);
    sink.onStatus(this.status(chain, 'down', 'starting'));
    await this.ensureStarted();
  }

  private async detach(chain: Chain): Promise<void> {
    this.sinks.delete(chain);
    this.lastTs.delete(chain);
    if (this.sinks.size > 0) return;
    if (this.starting !== null) await this.starting;
    const socket = this.socket;
    if (socket === null) return;
    this.socket = null;
    this.stopping = socket.stop().finally(() => {
      this.stopping = null;
    });
    await this.stopping;
  }

  private async ensureStarted(): Promise<void> {
    if (this.socket !== null) return;
    this.starting ??= this.openConnection().finally(() => {
      this.starting = null;
    });
    await this.starting;
  }

  private async openConnection(): Promise<void> {
    if (this.stopping !== null) await this.stopping;
    if (this.sinks.size === 0 || this.socket !== null) return;
    const url = this.options.url ?? (await this.protocol.resolveUrl());
    assertAllowedUrl(url, this.protocol.allowedHosts, ['wss:']);
    if (this.sinks.size === 0 || this.socket !== null) return;
    const socket = new ReconnectingWebSocket({
      url,
      clock: this.clock,
      logger: this.logger,
      random: this.options.random,
      createSocket: this.options.createSocket,
      heartbeatTimeoutMs: this.options.heartbeatTimeoutMs,
      handshakeTimeoutMs: this.options.handshakeTimeoutMs,
      backoffBaseMs: this.options.backoffBaseMs,
      backoffCapMs: this.options.backoffCapMs,
      ...this.protocol.socketOptions(),
      onMessage: (text) => {
        if (this.socket === socket) this.handleMessage(text);
      },
      onOpen: (ws) => {
        this.rejected.clear();
        for (const message of this.protocol.subscribeMessages()) ws.send(message);
      },
      onStatus: (event) => {
        if (this.socket === socket) this.handleStatus(event);
      },
    });
    this.socket = socket;
    socket.start();
  }

  private handleMessage(text: string): void {
    this.stats.frames += 1;
    let ticks: readonly CexTickEvent[];
    try {
      ticks = this.protocol.parse(text);
    } catch (error) {
      if (error instanceof FeedSubscriptionError) {
        this.handleRejection(error);
        return;
      }
      this.stats.parseErrors += 1;
      const entry = { venue: this.venue, err: errorMessage(error) };
      if (this.stats.parseErrors === 1) this.logger.warn(entry, 'unparseable exchange frame');
      else this.logger.debug(entry, 'unparseable exchange frame');
      return;
    }
    for (const tick of ticks) this.emitTick(tick);
  }

  /**
   * The exchange refused a subscription. The socket itself is healthy, so without this the venue
   * would read `connected` and silently age to `down`. The affected chains are told why, and the
   * connection is dropped so the reconnect backoff and the resubscribe hook retry the request,
   * unless the refusal names one symbol and another chain on this connection is still served: a
   * reconnect would then take the healthy symbol down on every retry.
   */
  private handleRejection(error: FeedSubscriptionError): void {
    this.stats.rejections += 1;
    const reason = errorMessage(error);
    const message = `subscription rejected: ${reason}`;
    const chains = error.chain === undefined ? [...this.sinks.keys()] : [error.chain];
    for (const chain of chains) {
      this.rejected.add(chain);
      this.sinks.get(chain)?.onStatus(this.status(chain, 'down', message));
    }
    const allRejected = [...this.sinks.keys()].every((chain) => this.rejected.has(chain));
    this.logger.warn(
      { venue: this.venue, chains, reason, reconnecting: allRejected },
      'exchange rejected the subscription',
    );
    if (allRejected) this.socket?.reconnectNow('subscription-rejected');
  }

  private emitTick(tick: CexTickEvent): void {
    const sink = this.sinks.get(tick.chain);
    if (sink === undefined) {
      this.stats.ignored += 1;
      return;
    }
    const ts = this.clock.now();
    let quote: VenueQuote;
    try {
      quote = quoteFromCexTick(
        {
          bid: tick.bid * this.basisFactor,
          ask: tick.ask * this.basisFactor,
          ...(tick.last === undefined ? {} : { last: tick.last * this.basisFactor }),
        },
        this.options.notionalUsd,
        this.takerFeeBps,
        this.depth,
        {
          venue: this.venue,
          chain: tick.chain,
          pair: pairForChain(tick.chain),
          ts,
          source: 'live',
        },
      );
    } catch (error) {
      if (error instanceof MoneyError) {
        this.stats.ignored += 1;
        this.logger.debug(
          { venue: this.venue, symbol: tick.symbol, err: error.message },
          'invalid level',
        );
        return;
      }
      throw error;
    }
    this.stats.quotes += 1;
    this.lastTs.set(tick.chain, ts);
    sink.onQuote(quote);
  }

  private handleStatus(event: WsStatusEvent): void {
    const mapped = mapWsStatus(event);
    if (mapped === null) return;
    for (const [chain, sink] of this.sinks) {
      sink.onStatus(this.status(chain, mapped.health, mapped.message));
    }
  }

  private status(chain: Chain, health: FeedHealth, message: string): FeedStatus {
    return {
      id: this.venue,
      chain,
      kind: 'cex',
      health,
      source: 'live',
      lastTs: this.lastTs.get(chain) ?? null,
      message,
    };
  }
}
