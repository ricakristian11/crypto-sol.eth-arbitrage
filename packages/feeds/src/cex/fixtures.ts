import { readFileSync } from 'node:fs';
import { safeJsonParse } from '../util/json.js';

/**
 * Raw frames recorded in the shape documented by each exchange (ARCHITECTURE §4) and stored as
 * JSON arrays under `__fixtures__/`. Tests re-serialise each frame to text, which is exactly what
 * the socket delivers. No keys or account data are involved: all three feeds are public.
 */
export function loadFixtureFrames(name: 'binance' | 'coinbase' | 'kraken'): string[] {
  const text = readFileSync(new URL(`./__fixtures__/${name}.json`, import.meta.url), 'utf8');
  const frames = safeJsonParse(text);
  if (!Array.isArray(frames)) throw new Error(`fixture ${name} must be an array`);
  return frames.map((frame) => JSON.stringify(frame));
}
