import { describe, expect, it } from 'vitest';
import { parseRangeHeader, RangeNotSatisfiableError } from '../src/server/transfer/range.js';

describe('HTTP Range parser', () => {
  it('returns null when no range is requested', () => {
    expect(parseRangeHeader(undefined, 1000)).toBeNull();
  });

  it('parses closed, open-ended, and suffix ranges', () => {
    expect(parseRangeHeader('bytes=0-499', 1000)).toEqual({ start: 0, end: 499 });
    expect(parseRangeHeader('bytes=500-', 1000)).toEqual({ start: 500, end: 999 });
    expect(parseRangeHeader('bytes=-200', 1000)).toEqual({ start: 800, end: 999 });
  });

  it('clamps the end offset to the file size', () => {
    expect(parseRangeHeader('bytes=900-5000', 1000)).toEqual({ start: 900, end: 999 });
  });

  it('rejects unsatisfiable and multi-range requests', () => {
    expect(() => parseRangeHeader('bytes=1000-1001', 1000)).toThrow(RangeNotSatisfiableError);
    expect(() => parseRangeHeader('bytes=0-1,2-3', 1000)).toThrow(RangeNotSatisfiableError);
    expect(() => parseRangeHeader('items=0-1', 1000)).toThrow(RangeNotSatisfiableError);
  });
});
