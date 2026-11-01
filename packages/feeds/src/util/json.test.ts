import { describe, expect, it } from 'vitest';
import { FeedParseError } from '../errors.js';
import { safeJsonParse } from './json.js';

describe('safeJsonParse', () => {
  it('parses ordinary JSON', () => {
    expect(safeJsonParse('{"a":[1,"x",null],"b":{"c":true}}')).toEqual({
      a: [1, 'x', null],
      b: { c: true },
    });
  });

  it('rejects prototype-pollution keys', () => {
    expect(() => safeJsonParse('{"__proto__":{"polluted":1}}')).toThrow(FeedParseError);
    expect(() => safeJsonParse('{"a":{"constructor":{"prototype":{"x":1}}}}')).toThrow(
      FeedParseError,
    );
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('wraps syntax errors', () => {
    expect(() => safeJsonParse('{nope')).toThrow(FeedParseError);
    expect(() => safeJsonParse('')).toThrow(FeedParseError);
  });
});
