import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { PIN_LENGTH } from '../../shared/constants.js';

export function randomId(bytes = 16): string {
  return randomBytes(bytes).toString('hex');
}

export function randomUuid(): string {
  return randomBytes(16).toString('hex').replace(
    /^(.{8})(.{4})(.{4})(.{4})(.{12})$/,
    '$1-$2-$3-$4-$5'
  );
}

export function generatePairingToken(): string {
  return randomBytes(24).toString('base64url');
}

export function generatePin(): string {
  const max = 10 ** PIN_LENGTH;
  return String(randomInt(0, max)).padStart(PIN_LENGTH, '0');
}

export function generateDesktopToken(): string {
  return randomBytes(32).toString('base64url');
}

export function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) {
    const dummy = Buffer.alloc(left.length);
    timingSafeEqual(left, dummy);
    return false;
  }
  return timingSafeEqual(left, right);
}

export function hashSessionId(sessionId: string): string {
  return createHash('sha256').update(sessionId).digest('hex');
}
