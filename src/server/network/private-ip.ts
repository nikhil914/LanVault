/**
 * LAN address classification.
 *
 * Only RFC 1918 private IPv4, loopback, and link-local addresses are accepted.
 * IPv4-mapped IPv6 forms of those addresses are normalized first.
 * Public, multicast, documentation, and unspecified addresses are rejected.
 */

export type IpFamily = 'ipv4' | 'ipv6' | 'invalid';

export interface ParsedIp {
  family: IpFamily;
  normalized: string;
  ipv4?: string;
}

function stripZoneId(ip: string): string {
  const zone = ip.indexOf('%');
  return zone === -1 ? ip : ip.slice(0, zone);
}

export function normalizeRemoteAddress(raw: string | undefined | null): ParsedIp {
  if (!raw) {
    return { family: 'invalid', normalized: '' };
  }

  let value = stripZoneId(raw.trim().toLowerCase());
  if (value.startsWith('[') && value.endsWith(']')) {
    value = value.slice(1, -1);
  }

  if (value.startsWith('::ffff:')) {
    const mapped = value.slice('::ffff:'.length);
    if (isIpv4(mapped)) {
      return { family: 'ipv4', normalized: mapped, ipv4: mapped };
    }
  }

  if (isIpv4(value)) {
    return { family: 'ipv4', normalized: value, ipv4: value };
  }

  if (isIpv6(value)) {
    return { family: 'ipv6', normalized: value };
  }

  return { family: 'invalid', normalized: value };
}

export function isIpv4(value: string): boolean {
  const parts = value.split('.');
  if (parts.length !== 4) {
    return false;
  }
  return parts.every((part) => {
    if (!/^\d{1,3}$/.test(part)) {
      return false;
    }
    const n = Number(part);
    return n >= 0 && n <= 255 && String(n) === part;
  });
}

export function isIpv6(value: string): boolean {
  if (!value.includes(':')) {
    return false;
  }
  try {
    const host = value.includes('%') ? value.slice(0, value.indexOf('%')) : value;
    // URL parser accepts bracketed IPv6 literals and rejects garbage.
    const parsed = new URL(`http://[${host}]/`);
    return parsed.hostname.length > 0;
  } catch {
    return false;
  }
}

function ipv4ToInt(ip: string): number {
  const parts = ip.split('.').map((part) => Number(part));
  return (
    (((parts[0] ?? 0) << 24) >>> 0) +
    (((parts[1] ?? 0) << 16) >>> 0) +
    (((parts[2] ?? 0) << 8) >>> 0) +
    ((parts[3] ?? 0) >>> 0)
  ) >>> 0;
}

function inIpv4Cidr(ip: string, base: string, prefix: number): boolean {
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return (ipv4ToInt(ip) & mask) === (ipv4ToInt(base) & mask);
}

export function isLoopbackAddress(raw: string | undefined | null): boolean {
  const parsed = normalizeRemoteAddress(raw);
  if (parsed.family === 'ipv4' && parsed.ipv4) {
    return inIpv4Cidr(parsed.ipv4, '127.0.0.0', 8);
  }
  if (parsed.family === 'ipv6') {
    return parsed.normalized === '::1';
  }
  return false;
}

export function isLinkLocalAddress(raw: string | undefined | null): boolean {
  const parsed = normalizeRemoteAddress(raw);
  if (parsed.family === 'ipv4' && parsed.ipv4) {
    return inIpv4Cidr(parsed.ipv4, '169.254.0.0', 16);
  }
  if (parsed.family === 'ipv6') {
    return parsed.normalized.startsWith('fe80:');
  }
  return false;
}

export function isRfc1918Address(raw: string | undefined | null): boolean {
  const parsed = normalizeRemoteAddress(raw);
  if (parsed.family !== 'ipv4' || !parsed.ipv4) {
    return false;
  }
  return (
    inIpv4Cidr(parsed.ipv4, '10.0.0.0', 8) ||
    inIpv4Cidr(parsed.ipv4, '172.16.0.0', 12) ||
    inIpv4Cidr(parsed.ipv4, '192.168.0.0', 16)
  );
}

/**
 * Returns true only for addresses that are allowed to speak to LanVault.
 * Spec ranges: RFC 1918, loopback, and link-local.
 */
export function isAllowedLanAddress(raw: string | undefined | null): boolean {
  const parsed = normalizeRemoteAddress(raw);
  if (parsed.family === 'invalid') {
    return false;
  }
  if (parsed.family === 'ipv4' && parsed.ipv4) {
    if (parsed.ipv4 === '0.0.0.0' || parsed.ipv4 === '255.255.255.255') {
      return false;
    }
    return isRfc1918Address(parsed.ipv4) || isLoopbackAddress(parsed.ipv4) || isLinkLocalAddress(parsed.ipv4);
  }
  return parsed.normalized === '::1' || parsed.normalized.startsWith('fe80:');
}

export function describeAddressClass(raw: string | undefined | null): string {
  if (isLoopbackAddress(raw)) return 'loopback';
  if (isRfc1918Address(raw)) return 'rfc1918';
  if (isLinkLocalAddress(raw)) return 'link-local';
  return 'rejected';
}

export function isInIpv4Subnet(raw: string | undefined | null, address: string, netmask: string): boolean {
  const parsed = normalizeRemoteAddress(raw);
  if (parsed.family !== 'ipv4' || !parsed.ipv4 || !isIpv4(address) || !isIpv4(netmask)) {
    return false;
  }
  const mask = ipv4ToInt(netmask);
  return (ipv4ToInt(parsed.ipv4) & mask) === (ipv4ToInt(address) & mask);
}
