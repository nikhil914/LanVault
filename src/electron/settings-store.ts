import path from 'node:path';
import { DEFAULT_IDLE_TIMEOUT_MS, DEFAULT_PORT } from '../shared/constants.js';
import { pickDefaultBindAddress } from '../server/network/adapters.js';
import { defaultDataDir, readJsonFile, writeJsonAtomic } from '../server/store/persist.js';

export interface HostSettings {
  bindAddress: string;
  port: number;
  tlsEnabled: boolean;
  idleTimeoutMs: number;
  windowCastEnabled: boolean;
}

export function settingsPath(dataDir = defaultDataDir()): string {
  return path.join(dataDir, 'host-settings.json');
}

export function loadHostSettings(dataDir = defaultDataDir()): HostSettings {
  return readJsonFile<HostSettings>(settingsPath(dataDir), {
    bindAddress: pickDefaultBindAddress(),
    port: DEFAULT_PORT,
    tlsEnabled: false,
    idleTimeoutMs: DEFAULT_IDLE_TIMEOUT_MS,
    windowCastEnabled: false
  });
}

export function saveHostSettings(settings: HostSettings, dataDir = defaultDataDir()): void {
  writeJsonAtomic(settingsPath(dataDir), settings);
}
