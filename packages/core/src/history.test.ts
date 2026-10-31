import { describe, expect, it } from 'vitest';
import { opportunity, quote, snapshot } from './__fixtures__/market.js';
import { evaluatePair } from './arbitrage.js';
import { HistoryError } from './errors.js';
import { History, executionRepriceTs, realizeExecution, realizeOutcome } from './history.js';
import { createRng } from './rng.js';

function filled(n: number, step = 1_000): History {
  const h = new History('solana', 1_000);
  for (let i = 0; i < n; i += 1) {
    h.push(snapshot(i * step, [quote('raydium', 100 + i), quote('orca', 100)]));
  }
  return h;
}

describe('History ring buffer', () => {
  it('keeps snapshots in order and evicts the oldest when full', () => {
    const h = new History('solana', 3);
    expect(h.size).toBe(0);
    expect(h.latest()).toBeNull();
    expect(h.first()).toBeNull();
    expect(h.lastTs()).toBeNull();
    for (let i = 1; i <= 5; i += 1) h.push(snapshot(i * 1_000, []));
    expect(h.size).toBe(3);
    expect(h.first()?.ts).toBe(3_000);
    expect(h.latest()?.ts).toBe(5_000);
    expect(h.toArray().map((s) => s.ts)).toEqual([3_000, 4_000, 5_000]);
    expect(h.at(1).ts).toBe(4_000);
    expect(() => h.at(3)).toThrow(HistoryError);
    expect(() => h.at(-1)).toThrow(HistoryError);
    h.clear();
    expect(h.size).toBe(0);
    expect(h.toArray()).toEqual([]);
  });

  it('rejects out-of-order, non-finite and wrong-chain snapshots; equal timestamps are allowed', () => {
    const h = new History('solana', 10);
    h.push(snapshot(1_000, []));
    h.push(snapshot(1_000, []));
    expect(h.size).toBe(2);
    expect(() => h.push(snapshot(999, []))).toThrow(HistoryError);
    expect(() => h.push(snapshot(Number.NaN, []))).toThrow(HistoryError);
    expect(() => h.push(snapshot(2_000, [], 'ethereum'))).toThrow(HistoryError);
    expect(() => new History('solana', 0)).toThrow(HistoryError);
    expect(() => new History('solana', 1.5)).toThrow(HistoryError);
  });

  it('at-or-before lookups never return a later sample', () => {
    const h = filled(50);
    expect(h.snapshotAt(-1)).toBeNull();
    expect(h.indexAtOrBefore(-1)).toBe(-1);
    expect(h.snapshotAt(0)?.ts).toBe(0);
    expect(h.snapshotAt(999)?.ts).toBe(0);
    expect(h.snapshotAt(1_000)?.ts).toBe(1_000);
    expect(h.snapshotAt(49_000)?.ts).toBe(49_000);
    expect(h.snapshotAt(1e9)?.ts).toBe(49_000);
    const rng = createRng(3);
    for (let i = 0; i < 500; i += 1) {
      const ts = rng.uniform(-2_000, 60_000);
      const s = h.snapshotAt(ts);
      if (ts < 0) {
        expect(s).toBeNull();
      } else {
        expect(s!.ts).toBeLessThanOrEqual(ts);
        expect(s!.ts).toBe(Math.min(49_000, Math.floor(ts / 1_000) * 1_000));
      }
    }
    expect(h.quoteAt(2_500, 'raydium')?.mid).toBe(102);
    expect(h.quoteAt(2_500, 'nope')).toBeNull();
    expect(h.quotesAt(-5)).toBeNull();
  });

  it('nextTsAfter and window respect the time bound', () => {
    const h = filled(5);
    expect(h.nextTsAfter(-1)).toBe(0);
    expect(h.nextTsAfter(0)).toBe(1_000);
    expect(h.nextTsAfter(1_500)).toBe(2_000);
    expect(h.nextTsAfter(4_000)).toBeNull();
    expect(h.window(2, 2_500).map((s) => s.ts)).toEqual([1_000, 2_000]);
    expect(h.window(10, 2_500).map((s) => s.ts)).toEqual([0, 1_000, 2_000]);
    expect(h.window(3).map((s) => s.ts)).toEqual([2_000, 3_000, 4_000]);
    expect(h.window(0)).toEqual([]);
    expect(h.window(3, -1)).toEqual([]);
  });
});

describe('realizeOutcome', () => {
  it('re-prices only with the quotes at opp.ts + latency and is null until then', () => {
    const h = new History('solana', 100);
    h.push(snapshot(0, [quote('raydium', 100), quote('orca', 101)]));
    const opp = opportunity(h.quoteAt(0, 'raydium')!, h.quoteAt(0, 'orca')!);
    expect(opp.ts).toBe(0);
    expect(realizeOutcome(h, opp, 600)).toBeNull();
    expect(executionRepriceTs(h, opp, 600)).toBeNull();
    expect(realizeExecution(h, opp, 600)).toBeNull();
    h.push(snapshot(500, [quote('raydium', 100), quote('orca', 100.2)]));
    expect(realizeOutcome(h, opp, 600)).toBeNull(); // history has not reached 600 yet
    h.push(snapshot(1_000, [quote('raydium', 100), quote('orca', 100.1)]));
    h.push(snapshot(2_000, [quote('raydium', 100), quote('orca', 150)]));
    const out = realizeOutcome(h, opp, 600)!;
    expect(out.ts).toBe(600);
    expect(out.latencyMs).toBe(600);
    expect(out.buy.ts).toBe(500);
    expect(out.sell.ts).toBe(500);
    expect(out.sell.mid).toBe(100.2); // the sample at-or-before 600, not the later ones
    const expected = evaluatePair(out.buy, out.sell, {
      notionalUsd: 1_000,
      rebalanceCostBps: 0,
      executionClass: 'atomic',
      now: 600,
    });
    expect(out.repriced).toEqual(expected);
    expect(out.realizedNetUsd).toBe(expected.netUsd);
    expect(out.realizedNetBps).toBe(expected.netBps);
    expect(realizeOutcome(h, opp, 1_500)!.sell.mid).toBe(100.1);
    expect(realizeOutcome(h, opp, 2_000)!.sell.mid).toBe(150);
    expect(realizeOutcome(h, opp, 2_001)).toBeNull();
    expect(() => realizeOutcome(h, opp, -1)).toThrow(HistoryError);
  });

  it('is null when a leg has no quote at the re-pricing time and keeps the rebalance cost', () => {
    const h = new History('solana', 100);
    h.push(snapshot(0, [quote('binance', 100), quote('orca', 101)]));
    const opp = opportunity(h.quoteAt(0, 'binance')!, h.quoteAt(0, 'orca')!, {
      rebalanceCostBps: 3,
    });
    expect(opp.executionClass).toBe('inventory');
    h.push(snapshot(1_000, [quote('binance', 100)]));
    expect(realizeOutcome(h, opp, 1_000)).toBeNull();
    h.push(snapshot(2_000, [quote('binance', 100), quote('orca', 100)]));
    const out = realizeOutcome(h, opp, 2_000)!;
    expect(out.repriced.executionClass).toBe('inventory');
    expect(out.repriced.fees.rebalanceUsd).toBeCloseTo(0.3, 12);
  });

  it('executionRepriceTs waits for the first sample after the send and realizeExecution uses it', () => {
    const h = new History('ethereum', 100);
    h.push(
      snapshot(
        0,
        [
          quote('uniswap-v3-500', 3_000, { chain: 'ethereum' }),
          quote('curve-tricrypto', 3_010, { chain: 'ethereum' }),
        ],
        'ethereum',
      ),
    );
    const opp = opportunity(h.quoteAt(0, 'uniswap-v3-500')!, h.quoteAt(0, 'curve-tricrypto')!);
    expect(executionRepriceTs(h, opp, 100)).toBeNull();
    h.push(
      snapshot(
        13_000,
        [
          quote('uniswap-v3-500', 3_000, { chain: 'ethereum' }),
          quote('curve-tricrypto', 3_001, { chain: 'ethereum' }),
        ],
        'ethereum',
      ),
    );
    // latency 100 ms would re-price at 100, but the first observed state after the send is 13 000
    expect(executionRepriceTs(h, opp, 100)).toBe(13_000);
    expect(executionRepriceTs(h, opp, 20_000)).toBe(20_000);
    const out = realizeExecution(h, opp, 100)!;
    expect(out.ts).toBe(13_000);
    expect(out.latencyMs).toBe(13_000);
    expect(out.sell.mid).toBe(3_001);
    expect(realizeExecution(h, opp, 20_000)).toBeNull();
  });
});
