import { DEFAULT_IDLE_TIMEOUT_MS, DEFAULT_PORT } from '../shared/constants.js';
import type { ServerSettings } from '../shared/types.js';
import { pickDefaultBindAddress } from './network/adapters.js';
import { defaultDataDir } from './store/persist.js';

export interface LanVaultServerOptions {
  dataDir?: string;
  port?: number;
  bindAddress?: string;
  tlsEnabled?: boolean;
  idleTimeoutMs?: number;
  windowCastEnabled?: boolean;
  autoApproveLoopback?: boolean;
  desktopToken?: string;
  logger?: boolean;
}

export function resolveServerOptions(options: LanVaultServerOptions = {}): Required<Omit<LanVaultServerOptions, 'desktopToken'>> & {
  dataDir: string;
  desktopToken?: string;
} {
  return {
    dataDir: options.dataDir ?? defaultDataDir(),
    port: options.port ?? Number(process.env.LANVAULT_PORT ?? DEFAULT_PORT),
    bindAddress: options.bindAddress ?? process.env.LANVAULT_BIND ?? pickDefaultBindAddress(),
    tlsEnabled: options.tlsEnabled ?? process.env.LANVAULT_TLS === '1',
    idleTimeoutMs: options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
    windowCastEnabled: options.windowCastEnabled ?? false,
    autoApproveLoopback: options.autoApproveLoopback ?? process.env.LANVAULT_AUTO_APPROVE === '1',
    logger: options.logger ?? process.env.LANVAULT_LOG === '1',
    desktopToken: options.desktopToken
  };
}

export function defaultSettings(options: ReturnType<typeof resolveServerOptions>): ServerSettings {
  return {
    port: options.port,
    bindAddress: options.bindAddress,
    tlsEnabled: options.tlsEnabled,
    idleTimeoutMs: options.idleTimeoutMs,
    windowCastEnabled: options.windowCastEnabled,
    autoApproveLoopback: options.autoApproveLoopback
  };
}
