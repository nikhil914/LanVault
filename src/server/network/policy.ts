import os from 'node:os';
import { isAllowedLanAddress, isInIpv4Subnet, isLoopbackAddress } from './private-ip.js';

export interface NetworkPolicy {
  /** Remote socket addresses that may talk to the server at all. */
  isAllowedRemote(raw: string | undefined | null): boolean;
  /** Host headers that name this server, which blocks DNS rebinding. */
  isAllowedHost(host: string | undefined): boolean;
  /** Browser origins allowed to open a WebSocket. */
  isAllowedOrigin(origin: string | undefined): boolean;
}

function findNetmask(address: string): string | null {
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries ?? []) {
      if ((String(entry.family) === 'IPv4' || String(entry.family) === '4') && entry.address === address) {
        return entry.netmask;
      }
    }
  }
  return null;
}

function hostnameOf(value: string): string {
  const trimmed = value.trim().toLowerCase();
  if (trimmed.startsWith('[')) {
    const end = trimmed.indexOf(']');
    return end === -1 ? trimmed : trimmed.slice(1, end);
  }
  const colon = trimmed.indexOf(':');
  return colon === -1 ? trimmed : trimmed.slice(0, colon);
}

export function createNetworkPolicy(bindAddress: string): NetworkPolicy {
  const netmask = isLoopbackAddress(bindAddress) ? null : findNetmask(bindAddress);
  const hosts = new Set([bindAddress.toLowerCase(), '127.0.0.1', 'localhost', '::1']);

  const isAllowedHostname = (hostname: string) => hosts.has(hostname);

  return {
    isAllowedRemote(raw) {
      if (!isAllowedLanAddress(raw)) return false;
      if (isLoopbackAddress(raw)) return true;
      if (isLoopbackAddress(bindAddress)) return false;
      // Only the subnet of the chosen adapter counts as "local". Without a
      // netmask (adapter vanished) fall back to the private-range check.
      return netmask ? isInIpv4Subnet(raw, bindAddress, netmask) : true;
    },
    isAllowedHost(host) {
      return Boolean(host) && isAllowedHostname(hostnameOf(host!));
    },
    isAllowedOrigin(origin) {
      if (!origin) return true;
      try {
        const url = new URL(origin);
        return (url.protocol === 'http:' || url.protocol === 'https:') && isAllowedHostname(hostnameOf(url.host));
      } catch {
        return false;
      }
    }
  };
}
