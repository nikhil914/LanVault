export interface ByteRange {
  start: number;
  end: number;
}

export class RangeNotSatisfiableError extends Error {
  readonly size: number;
  constructor(size: number) {
    super('Requested range not satisfiable');
    this.name = 'RangeNotSatisfiableError';
    this.size = size;
  }
}

/**
 * Parse a single HTTP Range header. Multi-range requests are rejected so the
 * server can stream one contiguous slice from disk.
 */
export function parseRangeHeader(header: string | undefined, size: number): ByteRange | null {
  if (!header) {
    return null;
  }
  const trimmed = header.trim();
  if (!trimmed.toLowerCase().startsWith('bytes=')) {
    throw new RangeNotSatisfiableError(size);
  }
  const spec = trimmed.slice('bytes='.length).trim();
  if (!spec || spec.includes(',')) {
    throw new RangeNotSatisfiableError(size);
  }

  const match = /^(\d*)-(\d*)$/.exec(spec);
  if (!match) {
    throw new RangeNotSatisfiableError(size);
  }

  const startRaw = match[1] ?? '';
  const endRaw = match[2] ?? '';

  if (startRaw === '' && endRaw === '') {
    throw new RangeNotSatisfiableError(size);
  }

  if (size === 0) {
    throw new RangeNotSatisfiableError(size);
  }

  if (startRaw === '') {
    const suffix = Number(endRaw);
    if (!Number.isInteger(suffix) || suffix <= 0) {
      throw new RangeNotSatisfiableError(size);
    }
    const start = Math.max(size - suffix, 0);
    return { start, end: size - 1 };
  }

  const start = Number(startRaw);
  if (!Number.isInteger(start) || start < 0 || start >= size) {
    throw new RangeNotSatisfiableError(size);
  }

  if (endRaw === '') {
    return { start, end: size - 1 };
  }

  const end = Number(endRaw);
  if (!Number.isInteger(end) || end < start) {
    throw new RangeNotSatisfiableError(size);
  }

  return { start, end: Math.min(end, size - 1) };
}
