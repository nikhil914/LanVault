import { createHash, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { sha256Fallback } from '../src/mobile/sha256.js';

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');

describe('phone SHA-256 fallback', () => {
  it.each([0, 1, 55, 56, 63, 64, 65, 1000, 4 * 1024 * 1024 + 7])('matches Node for %i bytes', (size) => {
    const data = randomBytes(size);
    expect(hex(sha256Fallback(new Uint8Array(data)))).toBe(createHash('sha256').update(data).digest('hex'));
  });
});
