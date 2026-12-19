import os from 'node:os';
import { WINDOWS_HOTSPOT_IP } from '../../shared/constants.js';
import type { NetworkAdapterInfo } from '../../shared/types.js';
import { isAllowedLanAddress, isLoopbackAddress, isRfc1918Address } from './private-ip.js';

// Hyper-V/WSL switches, VM host-only networks, containers and VPN tunnels
// usually have private addresses a phone on the Wi-Fi cannot reach.
const VIRTUAL_ADAPTER =
  /vethernet|hyper-v|wsl|virtualbox|vmware|vmnet|vbox|docker|podman|tailscale|zerotier|wireguard|openvpn|nordlynx|tap-|tun\d|\bvpn\b|npcap|bluetooth|loopback pseudo/;

export function classifyAdapter(name: string, address: string, internal: boolean): NetworkAdapterInfo['kind'] {
  const lower = name.toLowerCase();
  if (internal || isLoopbackAddress(address)) {
    return 'loopback';
  }
  if (VIRTUAL_ADAPTER.test(lower)) {
    return 'virtual';
  }
  if (address === WINDOWS_HOTSPOT_IP || lower.includes('local area connection*') || lower.includes('wi-fi direct') || lower.includes('microsoft wi-fi direct')) {
    return 'hotspot';
  }
  if (lower.includes('wi-fi') || lower.includes('wifi') || lower.includes('wlan') || lower.includes('wireless')) {
    return 'wifi';
  }
  if (lower.includes('ethernet') || lower.includes('eth') || lower.includes('lan')) {
    return 'ethernet';
  }
  return 'other';
}

export function listLocalIpv4Adapters(options?: { includeLoopback?: boolean }): NetworkAdapterInfo[] {
  const includeLoopback = options?.includeLoopback ?? false;
  const nets = os.networkInterfaces();
  const adapters: NetworkAdapterInfo[] = [];

  for (const [name, entries] of Object.entries(nets)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (String(entry.family) !== 'IPv4' && String(entry.family) !== '4') {
        continue;
      }
      if (!isAllowedLanAddress(entry.address)) {
        continue;
      }
      if (!includeLoopback && (entry.internal || isLoopbackAddress(entry.address))) {
        continue;
      }
      adapters.push({
        name,
        address: entry.address,
        netmask: entry.netmask,
        mac: entry.mac,
        cidr: entry.cidr ?? null,
        internal: entry.internal,
        kind: classifyAdapter(name, entry.address, entry.internal)
      });
    }
  }

  adapters.sort((a, b) => {
    const rank = (kind: NetworkAdapterInfo['kind']): number => {
      switch (kind) {
        case 'wifi':
          return 0;
        case 'ethernet':
          return 1;
        case 'hotspot':
          return 2;
        case 'other':
          return 3;
        case 'virtual':
          return 4;
        case 'loopback':
          return 5;
      }
    };
    return rank(a.kind) - rank(b.kind) || a.address.localeCompare(b.address);
  });

  return adapters;
}

export function assertBindableLanAddress(address: string): void {
  if (address === '0.0.0.0' || address === '::' || address === '::0') {
    throw new Error('LanVault refuses to bind to all interfaces. Select a specific local IPv4 adapter.');
  }
  if (!isAllowedLanAddress(address)) {
    throw new Error(`Bind address ${address} is not a private, loopback, or link-local address.`);
  }
  if (!isLoopbackAddress(address) && !isRfc1918Address(address) && !address.startsWith('169.254.')) {
    throw new Error(`Bind address ${address} is not a LAN IPv4 address.`);
  }

  const adapters = listLocalIpv4Adapters({ includeLoopback: true });
  const match = adapters.find((adapter) => adapter.address === address);
  if (!match) {
    throw new Error(`Bind address ${address} is not assigned to a local adapter.`);
  }
}

export function pickDefaultBindAddress(): string {
  const adapters = listLocalIpv4Adapters();
  const preferred =
    adapters.find((adapter) => adapter.kind === 'wifi') ??
    adapters.find((adapter) => adapter.kind === 'ethernet') ??
    adapters.find((adapter) => adapter.kind === 'hotspot') ??
    adapters[0];
  if (!preferred) {
    return '127.0.0.1';
  }
  return preferred.address;
}
