import { describe, expect, it } from 'vitest';
import {
  isAllowedLanAddress,
  isLoopbackAddress,
  isRfc1918Address,
  normalizeRemoteAddress
} from '../src/server/network/private-ip.js';
import { assertLanRemoteAddress } from '../src/server/network/lan-filter.js';
import { LanBindError } from '../src/shared/errors.js';

describe('LAN address filter', () => {
  it('allows RFC 1918, loopback, and link-local addresses', () => {
    expect(isAllowedLanAddress('10.0.0.8')).toBe(true);
    expect(isAllowedLanAddress('172.16.4.20')).toBe(true);
    expect(isAllowedLanAddress('172.31.255.1')).toBe(true);
    expect(isAllowedLanAddress('192.168.1.25')).toBe(true);
    expect(isAllowedLanAddress('192.168.137.1')).toBe(true);
    expect(isAllowedLanAddress('127.0.0.1')).toBe(true);
    expect(isAllowedLanAddress('169.254.10.20')).toBe(true);
    expect(isAllowedLanAddress('::1')).toBe(true);
    expect(isAllowedLanAddress('::ffff:192.168.0.44')).toBe(true);
    expect(isAllowedLanAddress('fe80::1')).toBe(true);
  });

  it('rejects public, multicast, and unspecified addresses', () => {
    expect(isAllowedLanAddress('8.8.8.8')).toBe(false);
    expect(isAllowedLanAddress('1.1.1.1')).toBe(false);
    expect(isAllowedLanAddress('172.15.0.1')).toBe(false);
    expect(isAllowedLanAddress('172.32.0.1')).toBe(false);
    expect(isAllowedLanAddress('11.0.0.1')).toBe(false);
    expect(isAllowedLanAddress('0.0.0.0')).toBe(false);
    expect(isAllowedLanAddress('255.255.255.255')).toBe(false);
    expect(isAllowedLanAddress('224.0.0.1')).toBe(false);
    expect(isAllowedLanAddress('2001:4860:4860::8888')).toBe(false);
    expect(isAllowedLanAddress('')).toBe(false);
    expect(isAllowedLanAddress(undefined)).toBe(false);
  });

  it('normalizes IPv4-mapped IPv6 addresses', () => {
    expect(normalizeRemoteAddress('::ffff:10.1.2.3')).toEqual({
      family: 'ipv4',
      normalized: '10.1.2.3',
      ipv4: '10.1.2.3'
    });
  });

  it('classifies loopback and RFC 1918 separately', () => {
    expect(isLoopbackAddress('127.0.0.2')).toBe(true);
    expect(isRfc1918Address('192.168.10.4')).toBe(true);
    expect(isRfc1918Address('127.0.0.1')).toBe(false);
  });

  it('throws LanBindError for public socket addresses', () => {
    expect(() => assertLanRemoteAddress('8.8.8.8')).toThrow(LanBindError);
    expect(assertLanRemoteAddress('192.168.1.9')).toBe('192.168.1.9');
  });
});
