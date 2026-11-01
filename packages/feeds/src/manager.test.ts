import {
  venuesForChain,
  type Chain,
  type FeedStatus,
  type NetworkFeeState,
  type VenueQuote,
} from '@arb/core';
import { describe, expect, it } from 'vitest';
import { FeedConfigError } from './errors.js';
import { FeedManager, type FeedManagerOptions } from './manager.js';
import { createFakeClock, settle, type FakeClock } from './testing/fakeClock.js';
import type { FeedAdapter, FeedSink } from './types.js';

/** Scriptable adapter: the test pushes quotes/statuses through `sink`. */
class FakeAdapter implements FeedAdapter {
  readonly kind = 'cex' as const;
  sink: FeedSink | null = null;
  starts = 0;
  stops = 0;
  failStarts = 0;
  constructor(
    readonly id: string,
    readonly chain: Chain,
    readonly venues: readonly string[],
  ) {}
  start(sink: FeedSink): Promise<void> {
    this.starts += 1;
    if (this.failStarts > 0) {
      this.failStarts -= 1;
      return Promise.reject(new Error('boom'));
    }
    this.sink = sink;
    return Promise.resolve();
  }
  stop(): Promise<void> {
    this.stops += 1;
    this.sink = null;
    return Promise.resolve();
  }
  quote(venue: string, ts: number, mid: number, source: VenueQuote['source'] = 'live'): void {
    this.sink?.onQuote({
      venue,
      chain: this.chain,
      pair: 'SOL/USDC',
      buyPrice: mid * 1.001,
      sellPrice: mid * 0.999,
      mid,
      fee: { lpOrTakerBps: 10, networkFeeUsd: 0, impactBps: 1 },
      source,
      ts,
    });
  }
  status(health: FeedStatus['health'], message?: string): void {
    this.sink?.onStatus({
      id: this.id,
      chain: this.chain,
      kind: this.kind,
      health,
      source: 'live',
      lastTs: null,
      message,
    });
  }
  fee(ts: number): void {
    const fee: NetworkFeeState = {
      chain: 'solana',
      ts,
      cuPriceMicroLamports: 1n,
      baseFeeLamports: 5_000n,
      jitoTipLamports: 0n,
    };
    this.sink?.onNetworkFee(fee);
  }
}

/** Fallback stand-in: emits simulated quotes for every venue each second once started. */
class FakeSim extends FakeAdapter {
  tickAll(ts: number): void {
    for (const venue of this.venues) this.quote(venue, ts, 100, 'simulated');
  }
}

interface Rig {
  clock: FakeClock;
  binance: FakeAdapter;
  raydium: FakeAdapter;
  sim: FakeSim;
  manager: FeedManager;
  events: { quotes: number; status: FeedStatus[]; fees: NetworkFeeState[] };
}

function rig(overrides: Partial<FeedManagerOptions> = {}): Rig {
  const clock = createFakeClock();
  const binance = new FakeAdapter('binance', 'solana', ['binance']);
  const raydium = new FakeAdapter('solana-onchain', 'solana', ['raydium', 'orca']);
  const sim = new FakeSim(
    'simulated',
    'solana',
    venuesForChain('solana').map((v) => v.id),
  );
  const manager = new FeedManager('solana', {
    env: 'dev',
    mode: 'live',
    fallback: 'simulated',
    adapters: () => [binance, raydium],
    fallbackAdapter: () => sim,
    staleAfterMs: 5_000,
    downAfterMs: 20_000,
    checkIntervalMs: 1_000,
    fallbackAfterMs: 10_000,
    clock,
    random: () => 0,
    ...overrides,
  });
  const events: Rig['events'] = { quotes: 0, status: [], fees: [] };
  manager.on('quotes', () => {
    events.quotes += 1;
  });
  manager.on('status', (s) => events.status.push(s));
  manager.on('fees', (f) => events.fees.push(f));
  return { clock, binance, raydium, sim, manager, events };
}

function statusOf(manager: FeedManager, venue: string): FeedStatus | undefined {
  return manager.snapshot().statuses.find((s) => s.id === venue);
}

describe('FeedManager policy', () => {
  it('rejects a simulated fallback or simulated mode in prod unless explicitly allowed', () => {
    expect(() => rig({ env: 'prod', fallback: 'simulated' })).toThrow(FeedConfigError);
    expect(() => rig({ env: 'prod', mode: 'simulated', fallback: 'none' })).toThrow(
      FeedConfigError,
    );
    expect(() =>
      rig({ env: 'prod', mode: 'simulated', fallback: 'none', allowSimulatedInProd: true }),
    ).not.toThrow();
    expect(() => rig({ env: 'prod', mode: 'live', fallback: 'none' })).not.toThrow();
    expect(() => rig({ env: 'beta' })).not.toThrow();
    expect(() => rig({ staleAfterMs: 0 })).toThrow(FeedConfigError);
  });
});

describe('FeedManager health and aggregation', () => {
  it('tracks live → stale → down from quote age and emits status transitions', async () => {
    const { clock, binance, raydium, manager, events } = rig({ fallback: 'none' });
    await manager.start();
    expect(binance.starts).toBe(1);
    expect(manager.snapshot()).toMatchObject({ chain: 'solana', dataSource: 'down', quotes: [] });
    binance.quote('binance', clock.now(), 150);
    raydium.quote('raydium', clock.now(), 150.5);
    expect(events.quotes).toBe(2);
    let snap = manager.snapshot();
    expect(snap.dataSource).toBe('live');
    expect(snap.quotes.map((q) => q.venue)).toEqual(['binance', 'raydium']);
    expect(statusOf(manager, 'binance')).toMatchObject({
      health: 'live',
      source: 'live',
      kind: 'cex',
    });
    expect(statusOf(manager, 'orca')?.health).toBe('down');
    clock.advance(5_001);
    expect(statusOf(manager, 'binance')?.health).toBe('stale');
    expect(manager.snapshot().dataSource).toBe('down'); // nothing is current
    raydium.quote('raydium', clock.now(), 151);
    expect(manager.snapshot().dataSource).toBe('live');
    clock.advance(20_001);
    snap = manager.snapshot();
    expect(statusOf(manager, 'binance')?.health).toBe('down');
    expect(statusOf(manager, 'raydium')?.health).toBe('down');
    expect(snap.quotes).toHaveLength(2); // last known quotes are still exposed, badged by status/ts
    expect(manager.latestQuote('binance')?.mid).toBe(150);
    const binanceTransitions = events.status.filter((s) => s.id === 'binance').map((s) => s.health);
    expect(binanceTransitions).toEqual(['live', 'stale', 'down']);
    await manager.stop();
    expect(binance.stops).toBe(1);
    expect(raydium.stops).toBe(1);
  });

  it('marks all venues of an adapter down on its down status and recovers on the next quote', async () => {
    const { clock, raydium, manager } = rig({ fallback: 'none' });
    await manager.start();
    raydium.quote('raydium', clock.now(), 1);
    raydium.quote('orca', clock.now(), 1);
    raydium.status('down', 'closed: 1006');
    expect(statusOf(manager, 'raydium')).toMatchObject({
      health: 'stale',
      message: 'closed: 1006',
    });
    clock.advance(5_001);
    expect(statusOf(manager, 'orca')?.health).toBe('down');
    raydium.quote('orca', clock.now(), 2);
    expect(statusOf(manager, 'orca')?.health).toBe('live');
    await manager.stop();
  });

  it('keeps the latest network fee state and emits fees events', async () => {
    const { clock, raydium, manager, events } = rig({ fallback: 'none' });
    await manager.start();
    raydium.fee(clock.now());
    expect(events.fees).toHaveLength(1);
    expect(manager.snapshot().fees?.chain).toBe('solana');
    const fee = manager.marketSnapshot().networkFee;
    expect(fee?.chain === 'solana' ? fee.cuPriceMicroLamports : null).toBe(1n);
    await manager.stop();
  });

  it('restarts an adapter whose start() rejected, with backoff on the clock', async () => {
    const { clock, binance, manager } = rig({ fallback: 'none' });
    binance.failStarts = 1;
    await manager.start();
    expect(binance.starts).toBe(1);
    expect(binance.sink).toBeNull();
    await clock.advanceAsync(1, 1);
    expect(binance.starts).toBe(2); // random 0 → immediate retry on the next tick
    expect(binance.sink).not.toBeNull();
    await manager.stop();
  });
});

describe('FeedManager fallback (dev/beta only)', () => {
  it('substitutes simulated quotes for venues down past the grace period and badges them', async () => {
    const { clock, binance, raydium, sim, manager } = rig({ env: 'beta' });
    await manager.start();
    binance.quote('binance', clock.now(), 150);
    expect(sim.starts).toBe(0);
    await clock.advanceAsync(9_000, 1_000);
    expect(sim.starts).toBe(0);
    await clock.advanceAsync(1_000, 1_000);
    await settle(2);
    expect(sim.starts).toBe(1); // raydium/orca/... never came up → fallback on
    expect(manager.fallbackActive).toBe(true);
    sim.tickAll(clock.now());
    expect(manager.snapshot().dataSource).toBe('simulated'); // binance is stale by now
    binance.quote('binance', clock.now(), 150);
    let snap = manager.snapshot();
    expect(snap.dataSource).toBe('mixed');
    const raydiumQuote = snap.quotes.find((q) => q.venue === 'raydium');
    expect(raydiumQuote?.source).toBe('simulated');
    expect(statusOf(manager, 'raydium')).toMatchObject({
      health: 'live',
      source: 'simulated',
      message: 'simulated fallback',
    });
    expect(statusOf(manager, 'binance')).toMatchObject({ health: 'live', source: 'live' });
    // the live venue is never replaced while it is current
    expect(snap.quotes.find((q) => q.venue === 'binance')?.source).toBe('live');
    // once the live adapter delivers, its quote wins again
    raydium.quote('raydium', clock.now(), 151);
    snap = manager.snapshot();
    expect(snap.quotes.find((q) => q.venue === 'raydium')?.source).toBe('live');
    expect(snap.quotes.find((q) => q.venue === 'raydium')?.mid).toBe(151);
    // every venue down → everything simulated
    clock.advance(21_000);
    sim.tickAll(clock.now());
    expect(manager.snapshot().dataSource).toBe('simulated');
    await manager.stop();
    expect(sim.stops).toBe(1);
  });

  it('never substitutes in prod: a down feed is reported as down', async () => {
    const { clock, binance, sim, manager } = rig({ env: 'prod', fallback: 'none' });
    await manager.start();
    binance.quote('binance', clock.now(), 150);
    await clock.advanceAsync(30_000, 1_000);
    expect(sim.starts).toBe(0);
    expect(manager.fallbackActive).toBe(false);
    const snap = manager.snapshot();
    expect(snap.dataSource).toBe('down');
    expect(snap.statuses.every((s) => s.health === 'down' && s.source === 'live')).toBe(true);
    // a stray simulated quote from a live adapter is dropped in prod
    binance.quote('binance', clock.now(), 1, 'simulated');
    expect(manager.latestQuote('binance')?.mid).toBe(150);
    await manager.stop();
  });

  it('reports replay data as replay, not live', async () => {
    const { clock, binance, manager } = rig({ mode: 'replay', fallback: 'none' });
    await manager.start();
    binance.quote('binance', clock.now(), 150, 'replay');
    expect(manager.snapshot().dataSource).toBe('replay');
    expect(statusOf(manager, 'binance')?.source).toBe('replay');
    await manager.stop();
  });
});
