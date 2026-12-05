import {
  DEFAULT_MAX_QUOTE_AGE_MS,
  DEFAULT_REBALANCE_COST_BPS,
  findOpportunities,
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

/** Adapter whose start() resolves only when the test says so (a CEX region probe in flight). */
class SlowAdapter extends FakeAdapter {
  private release: (() => void) | null = null;
  override start(sink: FeedSink): Promise<void> {
    if (this.failStarts > 0) return super.start(sink);
    this.starts += 1;
    return new Promise<void>((resolve) => {
      this.release = () => {
        this.sink = sink;
        resolve();
      };
    });
  }
  resolveStart(): void {
    this.release?.();
    this.release = null;
  }
}

/** Adapter that declares its own health cadence (one quote per 12 s block). */
class BlockAdapter extends FakeAdapter {
  healthThresholds(): { staleAfterMs: number; downAfterMs: number } {
    return { staleAfterMs: 24_000, downAfterMs: 48_000 };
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
    expect(() => rig({ env: 'prod', mode: 'replay', fallback: 'none' })).toThrow(/FEEDS=replay/);
    expect(() =>
      rig({ env: 'prod', mode: 'replay', fallback: 'none', allowSimulatedInProd: true }),
    ).not.toThrow();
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
    // A down venue has no current price: its last quote is withdrawn (status keeps lastTs/health).
    expect(snap.quotes).toHaveLength(0);
    expect(manager.latestQuote('binance')).toBeNull();
    expect(statusOf(manager, 'binance')?.lastTs).toBe(clock.now() - 25_002);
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

  it('stops an adapter whose start() was still pending when the manager stopped', async () => {
    const slow = new SlowAdapter('binance', 'solana', ['binance']);
    const { manager } = rig({ adapters: () => [slow], fallback: 'none' });
    const starting = manager.start();
    await settle(2);
    expect(slow.starts).toBe(1);
    const stopping = manager.stop(); // waits for the pending start, then the adapter is stopped
    expect(manager.isRunning).toBe(false);
    await settle(2);
    expect(slow.stops).toBe(0); // nothing to stop yet: start() has not resolved
    slow.resolveStart();
    await Promise.all([starting, stopping]);
    // The late start released its sink and socket instead of running on a stopped manager.
    expect(slow.stops).toBe(1);
    expect(slow.sink).toBeNull();
  });

  it('stops a restarted adapter whose start() was pending at shutdown', async () => {
    const slow = new SlowAdapter('binance', 'solana', ['binance']);
    slow.failStarts = 1;
    const { clock, manager } = rig({ adapters: () => [slow], fallback: 'none' });
    await manager.start(); // first attempt rejected → restart scheduled
    expect(slow.starts).toBe(1);
    await clock.advanceAsync(1, 1); // restart fires; start() now pending
    expect(slow.starts).toBe(2);
    const stopping = manager.stop();
    slow.resolveStart();
    await stopping;
    await settle(2);
    expect(slow.stops).toBe(1);
    expect(slow.sink).toBeNull();
  });

  it('applies an adapter-declared health cadence instead of the manager defaults', async () => {
    const block = new BlockAdapter('ethereum-dex', 'ethereum', ['uniswap-v3-500']);
    const cex = new FakeAdapter('binance', 'ethereum', ['binance']);
    const clock = createFakeClock();
    const manager = new FeedManager('ethereum', {
      env: 'dev',
      mode: 'live',
      fallback: 'none',
      adapters: () => [block, cex],
      clock,
      random: () => 0,
    });
    await manager.start();
    block.quote('uniswap-v3-500', clock.now(), 3_000);
    cex.quote('binance', clock.now(), 3_000);
    const health = (venue: string): string | undefined => statusOf(manager, venue)?.health;
    clock.advance(6_000);
    expect(health('uniswap-v3-500')).toBe('live'); // a block poller is not stale after 5 s
    expect(health('binance')).toBe('stale');
    clock.advance(6_000); // 12 s: next block
    expect(health('uniswap-v3-500')).toBe('live');
    clock.advance(12_001); // 24 s: two missed blocks
    expect(health('uniswap-v3-500')).toBe('stale');
    expect(health('binance')).toBe('down');
    clock.advance(24_000); // 48 s
    expect(health('uniswap-v3-500')).toBe('down');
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

  it('stops the fallback when the live venues recover and re-arms it for the next outage', async () => {
    const { clock, binance, raydium, sim, manager } = rig({ env: 'beta' });
    await manager.start();
    const all = (ts: number): void => {
      binance.quote('binance', ts, 150);
      raydium.quote('raydium', ts, 150);
      raydium.quote('orca', ts, 150);
    };
    all(clock.now());
    // Venues this rig has no adapter for (jupiter, meteora, coinbase, kraken) are ignored, so the
    // fallback is only needed when a venue with an adapter is down past the grace period.
    await clock.advanceAsync(15_000, 1_000);
    expect(sim.starts).toBe(0);
    // raydium/orca stop: down after 20 s, substituted once unhealthy for ≥ 10 s.
    for (let t = 0; t < 36; t += 1) {
      binance.quote('binance', clock.now(), 150);
      await clock.advanceAsync(1_000, 1_000);
    }
    await settle(2);
    expect(sim.starts).toBe(1);
    expect(manager.fallbackActive).toBe(true);
    sim.tickAll(clock.now());
    expect(manager.snapshot().quotes.find((q) => q.venue === 'raydium')?.source).toBe('simulated');
    // The live adapter recovers: the simulator is stopped and its quotes withdrawn.
    all(clock.now());
    await clock.advanceAsync(1_000, 1_000);
    expect(sim.stops).toBe(1);
    expect(manager.fallbackActive).toBe(false);
    expect(manager.snapshot().dataSource).toBe('live');
    // A later outage is not substituted while the venue is merely stale (no simulator restart);
    // once it is `down` (20 s) and past the grace period the simulator starts again.
    for (let t = 0; t < 19; t += 1) {
      binance.quote('binance', clock.now(), 150);
      await clock.advanceAsync(1_000, 1_000);
    }
    expect(statusOf(manager, 'raydium')?.health).toBe('stale');
    expect(sim.starts).toBe(1);
    expect(manager.snapshot().quotes.find((q) => q.venue === 'raydium')?.source).toBe('live');
    for (let t = 0; t < 3; t += 1) {
      binance.quote('binance', clock.now(), 150);
      await clock.advanceAsync(1_000, 1_000);
    }
    await settle(2);
    expect(statusOf(manager, 'raydium')?.health).toBe('down');
    expect(sim.starts).toBe(2);
    expect(manager.snapshot().quotes.find((q) => q.venue === 'raydium')).toBeUndefined();
    sim.tickAll(clock.now());
    expect(manager.snapshot().quotes.find((q) => q.venue === 'raydium')?.source).toBe('simulated');
    await manager.stop();
    expect(sim.stops).toBe(2);
  });

  it('anchors substituted simulated quotes to the live market: no phantom arbitrage', async () => {
    // Binance is live at 185 (far from the simulator's 150 start), Kraken never delivers.
    const clock = createFakeClock();
    const binance = new FakeAdapter('binance', 'solana', ['binance']);
    const kraken = new FakeAdapter('kraken', 'solana', ['kraken']);
    const manager = new FeedManager('solana', {
      env: 'beta',
      mode: 'live',
      fallback: 'simulated',
      adapters: () => [binance, kraken],
      simSeed: 42,
      clock,
      random: () => 0,
    });
    await manager.start();
    let substituted = 0;
    for (let t = 0; t < 90; t += 1) {
      binance.quote('binance', clock.now(), 185);
      const snap = manager.snapshot();
      const sim = snap.quotes.find((q) => q.venue === 'kraken');
      if (sim !== undefined) {
        substituted += 1;
        expect(sim.source).toBe('simulated');
        expect(snap.dataSource).toBe('mixed');
        // The venue keeps its simulated basis, but around the live price, not around 150.
        expect(Math.abs(sim.mid / 185 - 1) * 1e4).toBeLessThan(15);
        expect(sim.buyPrice).toBeGreaterThan(sim.sellPrice);
        expect(Math.abs((sim.buyPrice + sim.sellPrice) / 2 / sim.mid - 1) * 1e4).toBeLessThan(5);
        const opportunities = findOpportunities(snap.quotes, {
          notionalUsd: 1_000,
          rebalanceCostBps: DEFAULT_REBALANCE_COST_BPS,
          maxQuoteAgeMs: DEFAULT_MAX_QUOTE_AGE_MS.solana,
          now: snap.ts,
        });
        expect(opportunities).toHaveLength(2);
        for (const opp of opportunities) expect(Math.abs(opp.midSpreadBps)).toBeLessThan(15);
      }
      await clock.advanceAsync(1_000, 1_000);
    }
    expect(substituted).toBeGreaterThan(60);
    await manager.stop();
  });

  it('substitutes unscaled when no venue of the chain is live', async () => {
    const clock = createFakeClock();
    const binance = new FakeAdapter('binance', 'solana', ['binance']);
    const kraken = new FakeAdapter('kraken', 'solana', ['kraken']);
    const manager = new FeedManager('solana', {
      env: 'beta',
      mode: 'live',
      fallback: 'simulated',
      adapters: () => [binance, kraken],
      simSeed: 42,
      clock,
      random: () => 0,
    });
    await manager.start();
    await clock.advanceAsync(15_000, 1_000);
    const snap = manager.snapshot();
    expect(snap.dataSource).toBe('simulated');
    expect(snap.quotes.map((q) => q.venue)).toEqual(['binance', 'kraken']);
    // Nothing to anchor to: the simulator's own prices (150 start) are used as they are.
    for (const quote of snap.quotes) expect(Math.abs(quote.mid / 150 - 1)).toBeLessThan(0.02);
    await manager.stop();
  });

  it('keeps a block-cadence venue substituted for the whole block (no 6 s flapping)', async () => {
    const clock = createFakeClock();
    const dex = new BlockAdapter('ethereum-dex', 'ethereum', ['uniswap-v3-500']);
    const manager = new FeedManager('ethereum', {
      env: 'beta',
      mode: 'live',
      fallback: 'simulated',
      adapters: () => [dex],
      simSeed: 7,
      clock,
      random: () => 0,
    });
    const statuses: FeedStatus[] = [];
    manager.on('status', (s) => statuses.push(s));
    await manager.start();
    await clock.advanceAsync(11_000, 1_000); // grace period over, simulator running
    const missing: number[] = [];
    for (let t = 0; t < 40; t += 1) {
      const snap = manager.snapshot();
      const quote = snap.quotes.find((q) => q.venue === 'uniswap-v3-500');
      if (quote?.source !== 'simulated' || snap.dataSource !== 'simulated') missing.push(t);
      await clock.advanceAsync(1_000, 1_000);
    }
    expect(missing).toEqual([]);
    // One transition to live/simulated, then no status churn for three blocks.
    expect(statuses.filter((s) => s.id === 'uniswap-v3-500').map((s) => s.health)).toEqual([
      'live',
    ]);
    await manager.stop();
  });

  it('emits a quotes event for every update of a substituted venue', async () => {
    const clock = createFakeClock();
    const binance = new FakeAdapter('binance', 'solana', ['binance']);
    const manager = new FeedManager('solana', {
      env: 'beta',
      mode: 'live',
      fallback: 'simulated',
      adapters: () => [binance],
      simSeed: 42,
      clock,
      random: () => 0,
    });
    const updates: VenueQuote[] = [];
    manager.on('quotes', (event) => updates.push(event.updated));
    await manager.start();
    await clock.advanceAsync(30_000, 1_000);
    // Substituted from t = 10 s on: one simulated Binance update per 1 s simulator tick.
    expect(updates.length).toBeGreaterThanOrEqual(19);
    expect(updates.every((q) => q.venue === 'binance' && q.source === 'simulated')).toBe(true);
    expect(new Set(updates.map((q) => q.ts)).size).toBeGreaterThanOrEqual(19);
    await manager.stop();
  });

  it('never substitutes in prod: a down feed is reported as down', async () => {
    const { clock, binance, sim, manager } = rig({ env: 'prod', fallback: 'none' });
    await manager.start();
    binance.quote('binance', clock.now(), 150);
    // a stray simulated quote from a live adapter is dropped in prod
    binance.quote('binance', clock.now(), 1, 'simulated');
    expect(manager.latestQuote('binance')?.mid).toBe(150);
    await clock.advanceAsync(30_000, 1_000);
    expect(sim.starts).toBe(0);
    expect(manager.fallbackActive).toBe(false);
    const snap = manager.snapshot();
    expect(snap.dataSource).toBe('down');
    expect(snap.quotes).toEqual([]);
    expect(snap.statuses.every((s) => s.health === 'down' && s.source === 'live')).toBe(true);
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
