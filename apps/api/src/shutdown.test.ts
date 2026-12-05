/**
 * Shutdown: the orchestrator (recorder, pattern registry, feeds) must stop whatever the HTTP drain
 * does, the drain itself must be bounded, and the timeout path of the process must still stop the
 * state before it exits. Loopback sockets only; time is the injected fake clock.
 */
import type { MiningProvider } from '@arb/llm';
import { createFakeClock } from '@arb/feeds';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { silentLogger } from './logger.js';
import { Orchestrator, type LlmLoader } from './runtime/orchestrator.js';
import { HTTP_DRAIN_GRACE_MS } from './server.js';
import { createShutdown, SHUTDOWN_TIMEOUT_MS, STATE_STOP_TIMEOUT_MS } from './shutdown.js';
import { closeCodeOf, rawConnect, until, type RawPeer } from './testing/rawWs.js';
import { createTestServer, testConfig, type TestServer } from './testing/testServer.js';
import { WS_CLOSE, WS_SHUTDOWN_GRACE_MS } from './ws/hub.js';

let server: TestServer | null = null;
const rawPeers: RawPeer[] = [];
afterEach(async () => {
  for (const peer of rawPeers.splice(0)) peer.socket.destroy();
  await server?.close();
  server = null;
});

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
}

function deferred(): Deferred {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 20));
}

async function peer(url: string): Promise<RawPeer> {
  const p = await rawConnect(url);
  rawPeers.push(p);
  return p;
}

describe('server shutdown', () => {
  it('stops the orchestrator before the HTTP drain and bounds peers that ignore the close frame', async () => {
    server = await createTestServer({ WS_MAX_CONNECTIONS: '2', WS_MAX_CONNECTIONS_PER_IP: '5' });
    const { clock, orchestrator } = server;
    const hub = server.app.hub;
    const url = await server.listen();

    const normal = await peer(url);
    await until(() => hub.stats().connections === 1, 'the first peer');
    const abused = await peer(url);
    abused.sendText('{not json');
    await until(() => closeCodeOf(abused.received()) !== null, 'the abuse close frame');
    const refused = await peer(url);
    await until(() => closeCodeOf(refused.received()) !== null, 'the refusal');
    expect(closeCodeOf(refused.received())).toBe(WS_CLOSE.tryAgainLater);

    let closed = false;
    const closing = server.close().then(() => {
      closed = true;
    });
    // State shutdown does not wait for the sockets: nothing has advanced the clock yet.
    await until(() => !orchestrator.isStarted, 'the orchestrator to stop');
    await until(() => closeCodeOf(normal.received()) !== null, 'the shutdown close frame');
    expect(closeCodeOf(normal.received())).toBe(WS_CLOSE.goingAway);
    await tick();
    expect(closed).toBe(false);
    expect([normal, abused, refused].map((p) => p.isClosed())).toEqual([false, false, false]);

    clock.advance(WS_SHUTDOWN_GRACE_MS);
    await closing;
    await Promise.all([normal.closed, abused.closed, refused.closed]);
    expect(hub.stats()).toMatchObject({ connections: 0, closing: 0 });
    server = null;
  });

  it('does not wait for a mining request in flight: state stops, the drain is cut after the grace', async () => {
    const gate = deferred();
    let providerCalls = 0;
    const loadLlm: LlmLoader = async () => {
      const llm = await import('@arb/llm');
      const mock = llm.createMockProvider();
      const provider: MiningProvider = {
        name: mock.name,
        mine: async (request) => {
          providerCalls += 1;
          await gate.promise;
          return mock.mine(request);
        },
      };
      return {
        ...llm,
        createMiner: (input, deps = {}) => llm.createMiner(input, { ...deps, provider }),
      };
    };
    server = await createTestServer({ LLM_MIN_SAMPLES: '1' }, { loadLlm });
    const { clock, orchestrator } = server;
    const http = (await server.listen()).replace('ws://', 'http://');
    server.ticks(30);

    const mine = fetch(`${http}/api/patterns/mine`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    }).then(
      (res) => `status ${String(res.status)}`,
      () => 'connection closed',
    );
    await until(() => providerCalls === 1, 'the provider call');

    let closed = false;
    const closing = server.close().then(() => {
      closed = true;
    });
    await until(() => !orchestrator.isStarted, 'the orchestrator to stop');
    await tick();
    expect(closed).toBe(false); // the request still holds its connection

    clock.advance(HTTP_DRAIN_GRACE_MS);
    await closing;
    expect(await mine).toBe('connection closed');

    // The provider answers after the registry was flushed: the result must be dropped, not stored.
    gate.resolve();
    await tick();
    expect(orchestrator.miningRuns).toBe(0);
    expect(orchestrator.patterns.list('solana')).toEqual([]);
    server = null;
  });

  it('closes immediately when nothing is in flight and leaves no timer behind', async () => {
    server = await createTestServer();
    await server.listen();
    const { clock, orchestrator } = server;
    await server.close();
    expect(orchestrator.isStarted).toBe(false);
    expect(clock.pending()).toBe(0);
    server = null;
  });
});

describe('Orchestrator.stop', () => {
  it('is shared by concurrent callers: a second stop waits for the flush of the first', async () => {
    const orchestrator = new Orchestrator(testConfig(), {
      logger: silentLogger(),
      clock: createFakeClock(),
      random: () => 0.5,
    });
    await orchestrator.start();
    const flushed = deferred();
    const flush = vi
      .spyOn(orchestrator.patterns, 'flush')
      .mockImplementation(() => flushed.promise);
    let first = false;
    let second = false;
    const a = orchestrator.stop().then(() => {
      first = true;
    });
    const b = orchestrator.stop().then(() => {
      second = true;
    });
    await tick();
    expect(orchestrator.isStarted).toBe(false);
    expect([first, second]).toEqual([false, false]);
    flushed.resolve();
    await Promise.all([a, b]);
    expect(flush).toHaveBeenCalledTimes(1);
    await orchestrator.stop(); // already stopped: resolves at once
  });

  it('still closes the recorder and flushes the registry when a feed fails to stop', async () => {
    const orchestrator = new Orchestrator(testConfig(), {
      logger: silentLogger(),
      clock: createFakeClock(),
      random: () => 0.5,
    });
    await orchestrator.start();
    vi.spyOn(orchestrator.feeds.solana, 'stop').mockRejectedValue(new Error('socket stuck'));
    const flush = vi.spyOn(orchestrator.patterns, 'flush');
    await orchestrator.stop();
    expect(flush).toHaveBeenCalledTimes(1);
    expect(orchestrator.isStarted).toBe(false);
  });
});

describe('createShutdown', () => {
  function harness(
    close: () => Promise<void>,
    stop: () => Promise<void> = () => Promise.resolve(),
  ) {
    const clock = createFakeClock();
    const events: string[] = [];
    const shutdown = createShutdown({
      app: {
        close,
        orchestrator: {
          stop: () => {
            events.push('state stopped');
            return stop();
          },
        },
      },
      logger: silentLogger(),
      clock,
      exit: (code) => {
        events.push(`exit ${String(code)}`);
      },
    });
    return { clock, events, shutdown };
  }

  it('exits 0 once the server has closed, and only handles the first signal', async () => {
    let closes = 0;
    const h = harness(() => {
      closes += 1;
      return Promise.resolve();
    });
    h.shutdown('SIGTERM');
    h.shutdown('SIGINT');
    await tick();
    expect(closes).toBe(1);
    expect(h.events).toEqual(['exit 0']);
    expect(h.clock.pending()).toBe(0);
  });

  it('stops the state before exiting 1 when the server does not close in time', async () => {
    const h = harness(() => new Promise<void>(() => undefined));
    h.shutdown('SIGTERM');
    h.clock.advance(SHUTDOWN_TIMEOUT_MS - 1);
    await tick();
    expect(h.events).toEqual([]);
    h.clock.advance(1);
    await tick();
    expect(h.events).toEqual(['state stopped', 'exit 1']);
  });

  it('exits 1 after a bounded wait even when the state cannot be stopped', async () => {
    const h = harness(
      () => new Promise<void>(() => undefined),
      () => new Promise<void>(() => undefined),
    );
    h.shutdown('SIGTERM');
    h.clock.advance(SHUTDOWN_TIMEOUT_MS);
    await tick();
    expect(h.events).toEqual(['state stopped']);
    h.clock.advance(STATE_STOP_TIMEOUT_MS);
    await tick();
    expect(h.events).toEqual(['state stopped', 'exit 1']);
  });

  it('exits 1 when closing the server fails', async () => {
    const h = harness(() => Promise.reject(new Error('close failed')));
    h.shutdown('SIGTERM');
    await tick();
    expect(h.events).toEqual(['state stopped', 'exit 1']);
  });
});
