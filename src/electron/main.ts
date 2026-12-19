import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import {
  app,
  BrowserWindow,
  desktopCapturer,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  Notification,
  session,
  Tray
} from 'electron';
import { createLanVaultServer, type LanVaultRuntime } from '../server/app.js';
import { buildFirewallPlan } from '../server/firewall.js';
import { defaultDataDir } from '../server/store/persist.js';
import { loadHostSettings, saveHostSettings, type HostSettings } from './settings-store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

app.commandLine.appendSwitch('disable-features', 'WebRtcHideLocalIpsWithMdns');

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let runtime: LanVaultRuntime | null = null;
let hostSettings: HostSettings = loadHostSettings();
let quitting = false;
let castingLabel = '';

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
}

function trayIcon() {
  return nativeImage
    .createFromBuffer(
      Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
        'base64'
      )
    )
    .resize({ width: 16, height: 16 });
}

function apiBase(): string {
  const scheme = hostSettings.tlsEnabled ? 'https' : 'http';
  const port = runtime?.settings.port ?? hostSettings.port;
  return `${scheme}://127.0.0.1:${port}`;
}

function desktopUiUrl(): string {
  if (process.env.LANVAULT_DESKTOP_DEV_URL) {
    return process.env.LANVAULT_DESKTOP_DEV_URL;
  }
  return `${apiBase()}/desktop/`;
}

async function startRuntime(): Promise<void> {
  if (runtime) {
    await runtime.stop();
    runtime = null;
  }
  runtime = await createLanVaultServer({
    dataDir: defaultDataDir(),
    bindAddress: hostSettings.bindAddress,
    port: hostSettings.port,
    tlsEnabled: hostSettings.tlsEnabled,
    idleTimeoutMs: hostSettings.idleTimeoutMs,
    windowCastEnabled: hostSettings.windowCastEnabled,
    autoApproveLoopback: false,
    logger: false
  });
  await runtime.start();
  hostSettings.port = runtime.settings.port;
  saveHostSettings(hostSettings);

  runtime.sessions.on('pair-request', (request: { deviceName: string; remoteIp: string }) => {
    showMainWindow();
    mainWindow?.webContents.send('lanvault:host-event', { type: 'pair-request', payload: request });
    if (Notification.isSupported()) {
      new Notification({
        title: 'LanVault pairing request',
        body: `${request.deviceName} (${request.remoteIp}) wants to connect.`
      }).show();
    }
  });

  runtime.audit.on('event', (event: { action: string; deviceName: string | null; target: string | null }) => {
    if (event.action === 'UPLOAD' && Notification.isSupported()) {
      new Notification({
        title: 'LanVault upload',
        body: `${event.deviceName ?? 'Phone'} uploaded ${event.target ?? 'a file'}`
      }).show();
    }
    mainWindow?.webContents.send('lanvault:host-event', { type: 'audit', payload: event });
  });
}

function showMainWindow(): void {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function buildTrayMenu(): Menu {
  return Menu.buildFromTemplate([
    { label: 'Open LanVault', click: () => showMainWindow() },
    {
      label: castingLabel ? `Stop casting: ${castingLabel}` : 'Casting idle',
      enabled: Boolean(castingLabel),
      click: () => {
        runtime?.hub.stopCast();
        mainWindow?.webContents.send('lanvault:host-event', { type: 'stop-cast' });
      }
    },
    { type: 'separator' },
    {
      label: 'Panic kill switch',
      click: async () => {
        await runtime?.panic();
        quitting = true;
        app.quit();
      }
    },
    { type: 'separator' },
    {
      label: 'Quit',
      click: () => {
        quitting = true;
        app.quit();
      }
    }
  ]);
}

function refreshTray(): void {
  if (!tray) return;
  tray.setToolTip(castingLabel ? `LanVault — Casting ${castingLabel}` : 'LanVault');
  tray.setContextMenu(buildTrayMenu());
}

async function createWindow(): Promise<void> {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 1024,
    minHeight: 700,
    backgroundColor: '#070b14',
    title: 'LanVault',
    show: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      webSecurity: true
    }
  });

  mainWindow.on('close', (event) => {
    if (!quitting) {
      event.preventDefault();
      mainWindow?.hide();
    }
  });

  mainWindow.show();
}

async function loadDesktopUi(): Promise<void> {
  if (!mainWindow) return;
  await mainWindow.loadURL(desktopUiUrl());
}

function registerIpc(): void {
  ipcMain.handle('lanvault:bootstrap', async () => ({
    apiBase: apiBase(),
    desktopToken: runtime?.desktopToken ?? '',
    desktopUi: desktopUiUrl()
  }));

  ipcMain.handle('lanvault:pick-folder', async () => {
    const result = await dialog.showOpenDialog(mainWindow!, {
      properties: ['openDirectory']
    });
    return result.canceled ? null : result.filePaths[0] ?? null;
  });

  ipcMain.handle('lanvault:list-windows', async () => {
    const sources = await desktopCapturer.getSources({
      types: ['window'],
      thumbnailSize: { width: 320, height: 180 },
      fetchWindowIcons: true
    });
    return sources
      .filter((source) => source.name && source.name !== 'LanVault')
      .map((source) => ({
        id: source.id,
        name: source.name,
        thumbnailDataUrl: source.thumbnail.toDataURL(),
        appIconDataUrl: source.appIcon && !source.appIcon.isEmpty() ? source.appIcon.toDataURL() : null
      }));
  });

  ipcMain.handle('lanvault:firewall', async (_event, action: 'create' | 'remove') => {
    const plan = buildFirewallPlan(runtime?.settings.port ?? hostSettings.port);
    const command = action === 'create' ? plan.createCommand : plan.removeCommand;
    return await new Promise<{ ok: boolean; message: string }>((resolve) => {
      const child = spawn(
        'powershell.exe',
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', `Start-Process powershell -Verb RunAs -ArgumentList '-NoProfile -ExecutionPolicy Bypass -Command ${command.replace(/'/g, "''")}'`],
        { windowsHide: true }
      );
      child.on('exit', (code) => {
        resolve({
          ok: code === 0,
          message: code === 0 ? `${action} requested. Approve the UAC prompt if Windows asks.` : `Firewall helper exited with code ${code}.`
        });
      });
      child.on('error', (error) => resolve({ ok: false, message: error.message }));
    });
  });

  ipcMain.handle('lanvault:restart-server', async (_event, patch: Partial<HostSettings>) => {
    hostSettings = { ...hostSettings, ...patch };
    saveHostSettings(hostSettings);
    await startRuntime();
    if (mainWindow && !process.env.LANVAULT_DESKTOP_DEV_URL) {
      await mainWindow.loadURL(desktopUiUrl());
    }
    return { ok: true, apiBase: apiBase() };
  });

  ipcMain.handle('lanvault:show-window', async () => {
    showMainWindow();
  });

  ipcMain.handle('lanvault:casting-tray', async (_event, payload: { active: boolean; label?: string }) => {
    castingLabel = payload.active ? payload.label ?? 'window' : '';
    refreshTray();
  });
}

app.on('second-instance', () => showMainWindow());

app.whenReady().then(async () => {
  session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => {
    callback(permission === 'media' || permission === 'display-capture' || permission === 'fullscreen');
  });

  registerIpc();
  await createWindow();
  try {
    await startRuntime();
    await loadDesktopUi();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    dialog.showErrorBox('LanVault could not start', `${message}\n\nClose any older LanVault window and try again.`);
    quitting = true;
    app.quit();
  }

  tray = new Tray(trayIcon());
  refreshTray();
  tray.on('double-click', () => showMainWindow());
});

app.on('before-quit', () => {
  quitting = true;
});

app.on('window-all-closed', () => {
  // Keep running in the tray on Windows.
});

app.on('will-quit', async () => {
  await runtime?.stop();
});
