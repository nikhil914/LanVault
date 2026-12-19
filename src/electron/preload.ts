import { contextBridge, ipcRenderer, webUtils } from 'electron';

export interface WindowSourceInfo {
  id: string;
  name: string;
  thumbnailDataUrl: string;
  appIconDataUrl: string | null;
}

const api = {
  getBootstrap: () => ipcRenderer.invoke('lanvault:bootstrap') as Promise<{
    apiBase: string;
    desktopToken: string;
    desktopUi: string;
  }>,
  pickFolder: () => ipcRenderer.invoke('lanvault:pick-folder') as Promise<string | null>,
  pathForFile: (file: File) => webUtils.getPathForFile(file),
  listWindows: () => ipcRenderer.invoke('lanvault:list-windows') as Promise<WindowSourceInfo[]>,
  applyFirewall: (action: 'create' | 'remove') => ipcRenderer.invoke('lanvault:firewall', action) as Promise<{ ok: boolean; message: string }>,
  restartServer: (patch: { bindAddress?: string; port?: number; tlsEnabled?: boolean }) =>
    ipcRenderer.invoke('lanvault:restart-server', patch) as Promise<{ ok: boolean; apiBase: string; message?: string }>,
  getNetworkProfile: () =>
    ipcRenderer.invoke('lanvault:network-profile') as Promise<{ name: string | null; category: string | null } | null>,
  showWindow: () => ipcRenderer.invoke('lanvault:show-window'),
  setCastingTray: (active: boolean, label?: string) => ipcRenderer.invoke('lanvault:casting-tray', { active, label }),
  onHostEvent: (handler: (event: { type: string; payload?: unknown }) => void) => {
    const listener = (_event: unknown, data: { type: string; payload?: unknown }) => handler(data);
    ipcRenderer.on('lanvault:host-event', listener);
    return () => {
      ipcRenderer.removeListener('lanvault:host-event', listener);
    };
  }
};

contextBridge.exposeInMainWorld('lanvault', api);

export type LanVaultDesktopApi = typeof api;
