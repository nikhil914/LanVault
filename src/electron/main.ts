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
  Tray,
  type IpcMainInvokeEvent
} from 'electron';
import { createLanVaultServer, type LanVaultRuntime } from '../server/app.js';
import { buildFirewallPlan, encodePowerShell } from '../server/firewall.js';
import { listLocalIpv4Adapters, pickDefaultBindAddress } from '../server/network/adapters.js';
import { isIpv4 } from '../server/network/private-ip.js';
import { defaultDataDir } from '../server/store/persist.js';
import { DEFAULT_IDLE_TIMEOUT_MS, DEFAULT_PORT } from '../shared/constants.js';
import { loadHostSettings, saveHostSettings, type HostSettings } from './settings-store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, '..', '..');
const iconPath = path.join(appRoot, 'assets', 'icon.png');

if (!app.requestSingleInstanceLock()) {
  app.exit(0);
}

app.commandLine.appendSwitch('disable-features', 'WebRtcHideLocalIpsWithMdns');

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let runtime: LanVaultRuntime | null = null;
let hostSettings: HostSettings = loadHostSettings();
let quitting = false;
let castingLabel = '';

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

function isValidPort(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1024 && value <= 65535;
}

/** Repairs saved settings that no longer fit this PC (adapter gone, bad port). */
function sanitize(settings: HostSettings): HostSettings {
  const adapters = listLocalIpv4Adapters({ includeLoopback: true });
  const bindAddress = adapters.some((adapter) => adapter.address === settings.bindAddress)
    ? settings.bindAddress
    : pickDefaultBindAddress();
  const idle = settings.idleTimeoutMs;
  return {
    bindAddress,
    port: isValidPort(settings.port) ? settings.port : DEFAULT_PORT,
    tlsEnabled: settings.tlsEnabled === true,
    idleTimeoutMs: Number.isInteger(idle) && idle >= 60_000 ? idle : DEFAULT_IDLE_TIMEOUT_MS,
    windowCastEnabled: settings.windowCastEnabled === true
  };
}

async function launch(settings: HostSettings, port: number): Promise<LanVaultRuntime> {
  const next = await createLanVaultServer({
    dataDir: defaultDataDir(),
    bindAddress: settings.bindAddress,
    port,
    tlsEnabled: settings.tlsEnabled,
    idleTimeoutMs: settings.idleTimeoutMs,
    windowCastEnabled: settings.windowCastEnabled,
    autoApproveLoopback: false,
    logger: false
  });
  try {
    await next.start();
    return next;
  } catch (error) {
    await next.stop().catch(() => undefined);
    throw error;
  }
}

/** Starts the server, moving to a nearby free port if the saved one is taken. */
async function startRuntime(requested: HostSettings): Promise<void> {
  if (runtime) {
    await runtime.stop();
    runtime = null;
  }
  const settings = sanitize(requested);
  const ports = [settings.port, ...Array.from({ length: 10 }, (_, i) => settings.port + i + 1).filter((p) => p <= 65535), 0];
  let lastError: unknown = null;
  for (const port of ports) {
    try {
      runtime = await launch(settings, port);
      break;
    } catch (error) {
      lastError = error;
      if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') break;
    }
  }
  if (!runtime) {
    throw lastError instanceof Error ? lastError : new Error('LanVault could not start.');
  }
  hostSettings = { ...settings, port: runtime.settings.port };
  saveHostSettings(hostSettings);

  runtime.events.on('settings', (next: { idleTimeoutMs: number; windowCastEnabled: boolean }) => {
    hostSettings = { ...hostSettings, idleTimeoutMs: next.idleTimeoutMs, windowCastEnabled: next.windowCastEnabled };
    saveHostSettings(hostSettings);
  });

  runtime.sessions.on('pair-request', (request: { deviceName: string; remoteIp: string }) => {
    showMainWindow();
    mainWindow?.webContents.send('lanvault:host-event', { type: 'pair-request', payload: request });
    if (Notification.isSupported()) {
      new Notification({
        title: 'LanVault pairing request',
        body: `${request.deviceName} (${request.remoteIp}) wants to connect.`,
        icon: iconPath
      }).show();
    }
  });

  runtime.audit.on('event', (event: { action: string; deviceName: string | null; target: string | null }) => {
    if (event.action === 'UPLOAD') {
      queueUploadNotice(event.deviceName ?? 'Phone', event.target ?? 'a file');
    }
    mainWindow?.webContents.send('lanvault:host-event', { type: 'audit', payload: event });
  });
}

const uploadNotices = new Map<string, string[]>();
let uploadNoticeTimer: NodeJS.Timeout | null = null;

/** Batches uploads that land close together into one notification per phone. */
function queueUploadNotice(deviceName: string, target: string): void {
  const list = uploadNotices.get(deviceName) ?? [];
  list.push(target);
  uploadNotices.set(deviceName, list);
  if (uploadNoticeTimer) return;
  uploadNoticeTimer = setTimeout(() => {
    uploadNoticeTimer = null;
    if (Notification.isSupported()) {
      for (const [device, files] of uploadNotices) {
        const body = files.length === 1 ? `${device} uploaded ${files[0]}` : `${device} uploaded ${files.length} files`;
        new Notification({ title: 'LanVault upload', body, icon: iconPath }).show();
      }
    }
    uploadNotices.clear();
  }, 4000);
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
  tray.setToolTip(castingLabel ? `LanVault: casting ${castingLabel}` : 'LanVault');
  tray.setContextMenu(buildTrayMenu());
}

function isTrustedUrl(url: string): boolean {
  try {
    return new URL(url).origin === new URL(desktopUiUrl()).origin;
  } catch {
    return false;
  }
}

async function createWindow(): Promise<void> {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 1024,
    minHeight: 700,
    backgroundColor: '#070b14',
    title: 'LanVault',
    icon: iconPath,
    show: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      webSecurity: true
    }
  });

  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!isTrustedUrl(url)) event.preventDefault();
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

function runPowerShell(script: string): Promise<{ code: number | null; stdout: string }> {
  return new Promise((resolve) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodePowerShell(script)], {
      windowsHide: true
    });
    let stdout = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.on('exit', (code) => resolve({ code, stdout: stdout.trim() }));
    child.on('error', () => resolve({ code: -1, stdout: '' }));
  });
}

/** Runs a script elevated through the UAC prompt and waits for it to finish. */
function runElevated(script: string): Promise<{ code: number | null; stdout: string }> {
  const launcher =
    `$p = Start-Process powershell -Verb RunAs -Wait -PassThru -WindowStyle Hidden ` +
    `-ArgumentList '-NoProfile','-NonInteractive','-EncodedCommand','${encodePowerShell(script)}'; exit $p.ExitCode`;
  return runPowerShell(launcher);
}

function handle<T extends unknown[], R>(channel: string, fn: (event: IpcMainInvokeEvent, ...args: T) => Promise<R> | R): void {
  ipcMain.handle(channel, async (event, ...args) => {
    if (!isTrustedUrl(event.senderFrame?.url ?? '')) {
      throw new Error('Untrusted sender.');
    }
    return fn(event, ...(args as T));
  });
}

function registerIpc(): void {
  handle('lanvault:bootstrap', async () => ({
    apiBase: apiBase(),
    desktopToken: runtime?.desktopToken ?? '',
    desktopUi: desktopUiUrl()
  }));

  handle('lanvault:pick-folder', async () => {
    const result = await dialog.showOpenDialog(mainWindow!, {
      properties: ['openDirectory']
    });
    return result.canceled ? null : result.filePaths[0] ?? null;
  });

  handle('lanvault:list-windows', async () => {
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

  handle('lanvault:firewall', async (_event, action: 'create' | 'remove') => {
    const plan = buildFirewallPlan(runtime?.settings.port ?? hostSettings.port);
    const result = await runElevated(action === 'create' ? plan.createScript : plan.removeScript);
    if (result.code !== 0) {
      return { ok: false, message: 'Windows did not run the firewall change. Approve the prompt, or run the command shown below from an elevated PowerShell.' };
    }
    const check = await runPowerShell(plan.checkScript);
    const exists = check.stdout.endsWith('yes');
    if (action === 'create') {
      return exists
        ? { ok: true, message: `Firewall rule "${plan.ruleName}" is in place.` }
        : { ok: false, message: 'The firewall rule was not created.' };
    }
    return exists
      ? { ok: false, message: 'The firewall rule is still there.' }
      : { ok: true, message: 'Firewall rule removed.' };
  });

  handle('lanvault:network-profile', async () => {
    const address = runtime?.settings.bindAddress ?? hostSettings.bindAddress;
    if (!isIpv4(address) || address.startsWith('127.')) {
      return null;
    }
    const result = await runPowerShell(
      `$ip = Get-NetIPAddress -IPAddress '${address}' -ErrorAction SilentlyContinue | Select-Object -First 1; ` +
        `if ($ip) { Get-NetConnectionProfile -InterfaceIndex $ip.InterfaceIndex -ErrorAction SilentlyContinue | ` +
        `Select-Object -First 1 Name, @{n='Category';e={[string]$_.NetworkCategory}} | ConvertTo-Json -Compress }`
    );
    try {
      const parsed = JSON.parse(result.stdout) as { Name?: string; Category?: string };
      return { name: parsed.Name ?? null, category: parsed.Category ?? null };
    } catch {
      return null;
    }
  });

  handle('lanvault:restart-server', async (_event, patch: Partial<HostSettings>) => {
    const previous = hostSettings;
    const next: HostSettings = { ...previous };
    if (patch && typeof patch.bindAddress === 'string') next.bindAddress = patch.bindAddress;
    if (patch && patch.port !== undefined) {
      if (!isValidPort(patch.port)) {
        return { ok: false, apiBase: apiBase(), message: 'Use a port between 1024 and 65535.' };
      }
      next.port = patch.port;
    }
    if (patch && typeof patch.tlsEnabled === 'boolean') next.tlsEnabled = patch.tlsEnabled;
    try {
      await startRuntime(next);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await startRuntime(previous).catch(() => undefined);
      return { ok: false, apiBase: apiBase(), message: `Kept the previous settings. ${message}` };
    }
    if (mainWindow && !process.env.LANVAULT_DESKTOP_DEV_URL) {
      await mainWindow.loadURL(desktopUiUrl());
    }
    return { ok: true, apiBase: apiBase() };
  });

  handle('lanvault:show-window', async () => {
    showMainWindow();
  });

  handle('lanvault:casting-tray', async (_event, payload: { active: boolean; label?: string }) => {
    castingLabel = payload?.active ? String(payload.label ?? 'window').slice(0, 80) : '';
    refreshTray();
  });
}

app.on('second-instance', () => showMainWindow());

app.whenReady().then(async () => {
  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback) => {
    const allowed = permission === 'media' || permission === 'display-capture' || permission === 'fullscreen';
    callback(allowed && isTrustedUrl(webContents.getURL()));
  });

  registerIpc();
  await createWindow();
  try {
    try {
      await startRuntime(hostSettings);
    } catch {
      // Saved settings may point at an adapter or port this PC no longer has.
      await startRuntime({ ...hostSettings, bindAddress: pickDefaultBindAddress(), port: DEFAULT_PORT, tlsEnabled: false });
    }
    await loadDesktopUi();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    dialog.showErrorBox('LanVault could not start', `${message}\n\nCheck that a network adapter is connected, then open LanVault again.`);
    quitting = true;
    app.quit();
    return;
  }

  const image = nativeImage.createFromPath(iconPath);
  tray = new Tray(image.isEmpty() ? image : image.resize({ width: 16, height: 16 }));
  refreshTray();
  tray.on('click', () => showMainWindow());
  tray.on('double-click', () => showMainWindow());
});

app.on('before-quit', () => {
  quitting = true;
});

app.on('window-all-closed', () => {
  // Keep running in the tray on Windows.
});

app.on('will-quit', () => {
  void runtime?.stop();
});
