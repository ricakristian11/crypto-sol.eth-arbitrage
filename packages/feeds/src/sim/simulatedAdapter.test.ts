import { venuesForChain } from '@arb/core';
import { describe, expect, it } from 'vitest';
import { createFakeClock } from '../testing/fakeClock.js';
import { createRecordingSink } from '../testing/fakeSink.js';
import { SimulatedAdapter } from './simulatedAdapter.js';

describe('SimulatedAdapter', () => {
  it('ticks on the injected clock, emits every venue badged simulated plus the fee state', async () => {
    const clock = createFakeClock();
    const adapter = new SimulatedAdapter('solana', { seed: 42, tickIntervalMs: 1_000, clock });
    const sink = createRecordingSink();
    await adapter.start(sink);
    const venues = venuesForChain('solana').map((v) => v.id);
    expect(adapter.venues).toEqual(venues);
    expect(sink.quotes.map((q) => q.venue)).toEqual(venues);
    expect(
      sink.quotes.every(
        (q) => q.source === 'simulated' && q.chain === 'solana' && q.ts === clock.now(),
      ),
    ).toBe(true);
    expect(sink.fees).toHaveLength(1);
    expect(sink.fees[0]?.chain).toBe('solana');
    expect(sink.lastStatus()).toMatchObject({
      id: 'simulated',
      kind: 'sim',
      health: 'live',
      source: 'simulated',
    });
    clock.advance(2_999);
    expect(adapter.tickCount).toBe(3);
    expect(sink.quotes).toHaveLength(venues.length * 3);
    await adapter.stop();
    clock.advance(5_000);
    expect(adapter.tickCount).toBe(3);
    expect(sink.lastStatus()?.health).toBe('down');
  });

  it('is deterministic per seed and clock', async () => {
    const run = async (seed: number): Promise<string> => {
      const clock = createFakeClock();
      const adapter = new SimulatedAdapter('ethereum', { seed, tickIntervalMs: 500, clock });
      const sink = createRecordingSink();
      await adapter.start(sink);
      clock.advance(5_000);
      await adapter.stop();
      return JSON.stringify(
        sink.quotes.map((q) => [q.venue, q.ts, q.mid, q.buyPrice, q.sellPrice]),
      );
    };
    const a = await run(7);
    const b = await run(7);
    const c = await run(8);
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });
});
