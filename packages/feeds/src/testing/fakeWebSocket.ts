import { EventEmitter } from 'node:events';
import type WebSocket from 'ws';
import type { ClientOptions } from 'ws';
import type { SocketFactory } from '../util/reconnectingWebSocket.js';

/**
 * In-memory stand-in for a `ws` client used by adapter tests: the test plays the server by calling
 * `open()`, `serverMessage()` and `serverClose()`. Only the members ReconnectingWebSocket touches
 * are implemented, so the cast in `fakeSocketFactory` is the single place where the shape is trusted.
 */
export class FakeWebSocket extends EventEmitter {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readyState = FakeWebSocket.CONNECTING;
  readonly sent: string[] = [];
  readonly pings: number[] = [];
  terminated = 0;
  closeCalls: { code?: number; reason?: string }[] = [];

  constructor(
    readonly url: string,
    readonly options: ClientOptions,
  ) {
    super();
  }

  open(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.emit('open');
  }

  serverMessage(text: string): void {
    this.emit('message', Buffer.from(text, 'utf8'), false);
  }

  serverPing(): void {
    this.emit('ping', Buffer.alloc(0));
  }

  serverClose(code = 1000, reason = ''): void {
    this.readyState = FakeWebSocket.CLOSED;
    this.emit('close', code, Buffer.from(reason, 'utf8'));
  }

  serverError(message: string): void {
    this.emit('error', new Error(message));
  }

  send(data: string, cb?: (err?: Error) => void): void {
    this.sent.push(data);
    cb?.();
  }

  ping(): void {
    this.pings.push(Date.now());
  }

  close(code?: number, reason?: string): void {
    this.closeCalls.push({ code, reason });
    this.readyState = FakeWebSocket.CLOSING;
    setImmediate(() => {
      this.serverClose(code ?? 1005, reason ?? '');
    });
  }

  terminate(): void {
    this.terminated += 1;
    if (this.readyState === FakeWebSocket.CLOSED) return;
    this.readyState = FakeWebSocket.CLOSED;
    setImmediate(() => {
      this.emit('close', 1006, Buffer.alloc(0));
    });
  }
}

export interface FakeSocketHub {
  factory: SocketFactory;
  sockets: FakeWebSocket[];
  /** Most recently created socket. */
  current(): FakeWebSocket;
}

export function createFakeSocketHub(): FakeSocketHub {
  const sockets: FakeWebSocket[] = [];
  return {
    sockets,
    factory: (url, options) => {
      const socket = new FakeWebSocket(url, options);
      sockets.push(socket);
      return socket as unknown as WebSocket;
    },
    current: () => {
      const last = sockets[sockets.length - 1];
      if (last === undefined) throw new Error('no socket created yet');
      return last;
    },
  };
}
