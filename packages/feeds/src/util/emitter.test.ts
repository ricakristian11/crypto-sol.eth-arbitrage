import { describe, expect, it } from 'vitest';
import type { Logger } from '../types.js';
import { createEmitter } from './emitter.js';

interface Events {
  tick: number;
  label: string;
}

describe('createEmitter', () => {
  it('delivers typed payloads, supports unsubscribe and counts listeners', () => {
    const emitter = createEmitter<Events>();
    const ticks: number[] = [];
    const off = emitter.on('tick', (n) => ticks.push(n));
    emitter.on('label', () => undefined);
    emitter.emit('tick', 1);
    emitter.emit('label', 'x');
    expect(emitter.listenerCount('tick')).toBe(1);
    off();
    emitter.emit('tick', 2);
    expect(ticks).toEqual([1]);
    emitter.removeAllListeners();
    expect(emitter.listenerCount('label')).toBe(0);
  });

  it('logs a throwing listener and keeps delivering to the others', () => {
    const errors: string[] = [];
    const logger: Logger = {
      debug: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: (obj) => errors.push(JSON.stringify(obj)),
    };
    const emitter = createEmitter<Events>(logger);
    const seen: number[] = [];
    emitter.on('tick', () => {
      throw new Error('boom');
    });
    emitter.on('tick', (n) => seen.push(n));
    emitter.emit('tick', 5);
    expect(seen).toEqual([5]);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('boom');
  });
});
