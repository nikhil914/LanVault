import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AuditEvent, ClipboardState, NetworkAdapterInfo, NoteRecord, PublicDevice, ServerSettings } from '../shared/types.js';
import type { CastSignalPayload, ServerWsMessage } from '../shared/ws-contract.js';
import {
  applySenderQuality,
  captureWindow,
  createLanPeer,
  signalFromIce
} from '../cast/peer.js';
import { DEFAULT_CAST_QUALITY, type CastQuality } from '../cast/quality.js';
import { desktopFetch, desktopWsUrl, type DesktopBootstrap } from './api.js';

type Tab = 'pair' | 'shares' | 'devices' | 'clipboard' | 'cast' | 'audit' | 'settings';

interface DesktopShare {
  shareId: string;
  displayName: string;
  permission: 'read-only' | 'drop-box' | 'read-write';
  allowDeleteRename: boolean;
  expiresAt: number | null;
  temporary: boolean;
  available: boolean;
  canonicalRoot: string;
}

interface PendingPair {
  requestId: string;
  deviceName: string;
  userAgent: string;
  remoteIp: string;
}

interface DesktopState {
  settings: ServerSettings;
  pairing: { pin: string; token: string; expiresAt: number; url: string; open: boolean };
  shares: DesktopShare[];
  devices: PublicDevice[];
  pending: PendingPair[];
  tlsFingerprint: string | null;
  adapters: NetworkAdapterInfo[];
}

interface WindowSource {
  id: string;
  name: string;
  thumbnailDataUrl: string;
  appIconDataUrl: string | null;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : 'Something went wrong.';
}

function formatBytes(value: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let size = value;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }
  return unit === 0 ? `${Math.round(value)} B` : `${size.toFixed(1)} ${units[unit]}`;
}

function formatExpiry(expiresAt: number | null): string {
  if (!expiresAt) return 'No time limit';
  const minutes = Math.max(0, Math.round((expiresAt - Date.now()) / 60_000));
  return minutes < 60 ? `Ends in ${minutes} min` : `Ends ${new Date(expiresAt).toLocaleString()}`;
}

interface TransferRow {
  uploadId: string;
  fileName: string;
  deviceName: string;
  bytesReceived: number;
  totalBytes: number;
  speedBps: number;
  status: string;
}

export function App() {
  const [boot, setBoot] = useState<DesktopBootstrap | null>(null);
  const [tab, setTab] = useState<Tab>('pair');
  const [state, setState] = useState<DesktopState | null>(null);
  const [qr, setQr] = useState<string>('');
  const [error, setError] = useState<string>('');
  const [audit, setAudit] = useState<AuditEvent[]>([]);
  const [auditSearch, setAuditSearch] = useState('');
  const [clipboard, setClipboard] = useState<ClipboardState | null>(null);
  const [notes, setNotes] = useState<NoteRecord[]>([]);
  const [noteText, setNoteText] = useState('');
  const [clipText, setClipText] = useState('');
  const [transfers, setTransfers] = useState<Record<string, TransferRow>>({});
  const [windows, setWindows] = useState<WindowSource[]>([]);
  const [quality, setQuality] = useState<CastQuality>(DEFAULT_CAST_QUALITY);
  const [castTarget, setCastTarget] = useState('');
  const [casting, setCasting] = useState<{ windowName: string; deviceName: string } | null>(null);
  const [stopped, setStopped] = useState(false);
  const [notice, setNotice] = useState('');
  const [profile, setProfile] = useState<{ name: string | null; category: string | null } | null>(null);
  const [firewall, setFirewall] = useState<{ createCommand: string; removeCommand: string; notes: string[] } | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const pcRef = useRef<RTCPeerConnection | null>(null);
  const streamRef = useRef<MediaStream | null>(null);

  const bootRef = useRef<DesktopBootstrap | null>(null);
  const auditSearchRef = useRef(auditSearch);
  const pendingIceRef = useRef<RTCIceCandidateInit[]>([]);
  const refreshTimer = useRef<number | null>(null);
  auditSearchRef.current = auditSearch;

  const loadState = useCallback(async (current: DesktopBootstrap) => {
    const [next, nextClipboard, nextNotes, nextFirewall] = await Promise.all([
      desktopFetch<DesktopState>(current, '/api/desktop/state'),
      desktopFetch<ClipboardState>(current, '/api/desktop/clipboard'),
      desktopFetch<NoteRecord[]>(current, '/api/desktop/notes'),
      desktopFetch<{ createCommand: string; removeCommand: string; notes: string[] }>(current, '/api/desktop/firewall')
    ]);
    setState(next);
    setClipboard(nextClipboard);
    setNotes(nextNotes);
    setFirewall(nextFirewall);
  }, []);

  const loadQr = useCallback(async (current: DesktopBootstrap) => {
    const qrInfo = await desktopFetch<{ dataUrl: string }>(current, '/api/desktop/qr');
    setQr(qrInfo.dataUrl);
  }, []);

  /** Coalesces bursts of server events into one reload of the console state. */
  const scheduleRefresh = useCallback(() => {
    if (refreshTimer.current !== null) return;
    refreshTimer.current = window.setTimeout(() => {
      refreshTimer.current = null;
      const current = bootRef.current;
      if (current) void loadState(current).catch((err) => setError(errorText(err)));
    }, 250);
  }, [loadState]);

  const refresh = useCallback(async () => {
    const current = bootRef.current;
    if (!current) return;
    await Promise.all([loadState(current), loadQr(current)]);
  }, [loadState, loadQr]);

  useEffect(() => {
    const onRejection = (event: PromiseRejectionEvent) => {
      setError(errorText(event.reason));
      event.preventDefault();
    };
    window.addEventListener('unhandledrejection', onRejection);
    return () => window.removeEventListener('unhandledrejection', onRejection);
  }, []);

  useEffect(() => {
    void (async () => {
      try {
        const info = window.lanvault
          ? await window.lanvault.getBootstrap()
          : {
              apiBase: window.location.origin,
              desktopToken: new URLSearchParams(window.location.search).get('desktopToken') ?? window.prompt('Desktop token') ?? ''
            };
        const nextBoot = { apiBase: info.apiBase, desktopToken: info.desktopToken };
        bootRef.current = nextBoot;
        setBoot(nextBoot);
        await Promise.all([loadState(nextBoot), loadQr(nextBoot)]);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Failed to start desktop console.');
      }
    })();
  }, [loadState, loadQr]);

  useEffect(() => {
    if (!boot) return;
    let ws: WebSocket | null = null;
    let closed = false;
    let retry = 0;
    let retryTimer: number | null = null;
    let ping: number | null = null;

    const connect = () => {
      ws = new WebSocket(desktopWsUrl(boot));
      wsRef.current = ws;
      ws.onopen = () => {
        retry = 0;
        scheduleRefresh();
      };
      ws.onmessage = (event) => {
        let message: ServerWsMessage;
        try {
          message = JSON.parse(String(event.data)) as ServerWsMessage;
        } catch {
          return;
        }
        if (message.type === 'pair:request' || message.type === 'devices:updated' || message.type === 'shares:updated') {
          scheduleRefresh();
        }
        if (message.type === 'pairing:rotated') {
          scheduleRefresh();
          void loadQr(boot);
        }
        if (message.type === 'clipboard:updated') {
          setClipboard({
            text: message.text,
            updatedAt: message.updatedAt,
            source: message.source,
            deviceId: null,
            deviceName: message.deviceName
          });
          setClipText(message.text);
        }
        if (message.type === 'notes:updated') {
          void desktopFetch<NoteRecord[]>(boot, '/api/desktop/notes').then(setNotes);
        }
        if (message.type === 'transfer:progress') {
          const p = message.progress;
          setTransfers((current) => {
            const next = { ...current, [p.uploadId]: { ...p } };
            // Keep the list short: finished rows beyond the last 20 drop off.
            const rows = Object.values(next);
            const finished = rows.filter((row) => row.status !== 'active');
            for (const row of finished.slice(0, Math.max(0, finished.length - 20))) delete next[row.uploadId];
            return next;
          });
        }
        if (message.type === 'audit:event') {
          const search = auditSearchRef.current.trim().toLowerCase();
          const row = message.event;
          const haystack = [row.action, row.deviceName, row.remoteIp, row.target].filter(Boolean).join(' ').toLowerCase();
          if (!search || haystack.includes(search)) {
            setAudit((current) =>
              [{ ...row, deviceId: null, shareId: null, detail: null } as AuditEvent, ...current].slice(0, 200)
            );
          }
        }
        if (message.type === 'server:panic') {
          setStopped(true);
        }
        if (message.type === 'cast:signal') {
          void handleRemoteSignal(message.payload).catch((err) => setError(errorText(err)));
        }
        if (message.type === 'cast:state') {
          if (!message.active) {
            void stopCast(false);
          } else if (message.windowName) {
            setCasting({ windowName: message.windowName, deviceName: message.deviceName ?? 'Phone' });
          }
        }
      };
      ws.onclose = () => {
        if (ping !== null) window.clearInterval(ping);
        if (closed) return;
        retry += 1;
        retryTimer = window.setTimeout(connect, Math.min(10_000, 500 * 2 ** Math.min(retry, 5)));
      };
      ping = window.setInterval(() => {
        if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'ping' }));
      }, 15000);
    };

    connect();
    return () => {
      closed = true;
      if (retryTimer !== null) window.clearTimeout(retryTimer);
      if (ping !== null) window.clearInterval(ping);
      ws?.close();
    };
    // handleRemoteSignal and stopCast only touch refs and state setters.
  }, [boot, scheduleRefresh, loadQr]);

  useEffect(() => {
    if (!boot) return;
    const timer = window.setTimeout(() => {
      void desktopFetch<{ events: AuditEvent[] }>(boot, `/api/desktop/audit?search=${encodeURIComponent(auditSearch)}`).then((body) => setAudit(body.events));
    }, 200);
    return () => window.clearTimeout(timer);
  }, [boot, auditSearch]);

  useEffect(() => {
    return window.lanvault?.onHostEvent((event) => {
      if (event.type === 'pair-request') scheduleRefresh();
      if (event.type === 'stop-cast') void stopCast();
    });
  }, [scheduleRefresh]);

  useEffect(() => {
    if (tab !== 'settings' || !window.lanvault) return;
    void window.lanvault.getNetworkProfile().then(setProfile).catch(() => setProfile(null));
  }, [tab]);

  const pending = state?.pending[0] ?? null;
  const pendingCount = state?.pending.length ?? 0;

  async function addShare(folderPath: string, permission: DesktopShare['permission'], allowDeleteRename: boolean, expiresInMinutes: number | null) {
    if (!boot) return;
    await desktopFetch(boot, '/api/desktop/shares', {
      method: 'POST',
      body: JSON.stringify({ folderPath, permission, allowDeleteRename, expiresInMinutes })
    });
    await refresh();
  }

  async function handleRemoteSignal(payload: CastSignalPayload) {
    const pc = pcRef.current;
    if (!pc) return;
    if (payload.kind === 'answer' && payload.sdp) {
      await pc.setRemoteDescription({ type: 'answer', sdp: payload.sdp });
      // Candidates that arrived before the answer can only be added now.
      for (const candidate of pendingIceRef.current.splice(0)) {
        await pc.addIceCandidate(candidate);
      }
    }
    if (payload.kind === 'ice' && payload.candidate) {
      if (pc.remoteDescription) {
        await pc.addIceCandidate(payload.candidate);
      } else {
        pendingIceRef.current.push(payload.candidate);
      }
    }
    if (payload.kind === 'quality' && payload.quality) {
      setQuality(payload.quality);
      await applySenderQuality(pc, payload.quality);
    }
  }

  async function startCast(source: WindowSource) {
    if (!boot || !state || !castTarget) {
      setError('Select a paired phone before casting.');
      return;
    }
    if (!state.settings.windowCastEnabled) {
      setError('Enable window casting in Settings first.');
      return;
    }
    await stopCast(false);
    const stream = await captureWindow(source.id, quality);
    const pc = createLanPeer();
    stream.getTracks().forEach((track) => pc.addTrack(track, stream));
    pc.onicecandidate = (event) => {
      if (event.candidate && wsRef.current?.readyState === WebSocket.OPEN) {
        wsRef.current.send(JSON.stringify({ type: 'cast:signal', payload: signalFromIce(event.candidate, castTarget) }));
      }
    };
    const device = state.devices.find((item) => item.deviceId === castTarget);
    wsRef.current?.send(JSON.stringify({ type: 'cast:start', deviceId: castTarget, windowName: source.name }));
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    wsRef.current?.send(JSON.stringify({
      type: 'cast:signal',
      payload: { kind: 'offer', deviceId: castTarget, sdp: offer.sdp }
    }));
    await applySenderQuality(pc, quality);
    pcRef.current = pc;
    streamRef.current = stream;
    setCasting({ windowName: source.name, deviceName: device?.deviceName ?? 'Phone' });
    await window.lanvault?.setCastingTray(true, source.name);
  }

  async function stopCast(notify = true) {
    pendingIceRef.current = [];
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
    pcRef.current?.close();
    pcRef.current = null;
    if (notify) {
      wsRef.current?.send(JSON.stringify({ type: 'cast:stop' }));
    }
    setCasting(null);
    await window.lanvault?.setCastingTray(false);
  }

  async function applyFirewall(action: 'create' | 'remove') {
    if (!window.lanvault || !firewall) {
      if (firewall) await navigator.clipboard.writeText(action === 'create' ? firewall.createCommand : firewall.removeCommand);
      setNotice('Command copied. Paste it into an elevated PowerShell window.');
      return;
    }
    setNotice('Waiting for the Windows permission prompt…');
    const result = await window.lanvault.applyFirewall(action);
    setNotice(result.ok ? result.message : '');
    if (!result.ok) setError(result.message);
  }

  async function restartWith(patch: { bindAddress?: string; port?: number; tlsEnabled?: boolean }) {
    if (!window.lanvault) {
      setError('Restart LanVault from the desktop app to change this.');
      return;
    }
    setNotice('Restarting sharing…');
    const result = await window.lanvault.restartServer(patch);
    if (!result.ok) {
      setNotice('');
      setError(result.message ?? 'The change could not be applied.');
      return;
    }
    window.location.reload();
  }

  const tabs = useMemo(() => ([
    ['pair', 'Pair'],
    ['shares', 'Shares'],
    ['devices', 'Devices'],
    ['clipboard', 'Clipboard'],
    ['cast', 'Cast'],
    ['audit', 'Audit'],
    ['settings', 'Settings']
  ] as Array<[Tab, string]>), []);

  if (!boot || !state) {
    return <div className="flex h-full items-center justify-center text-slate-300">{error || 'Starting LanVault…'}</div>;
  }

  return (
    <div className="flex h-full">
      <aside className="flex w-56 flex-col border-r border-slate-800 bg-vault-900 p-4">
        <div className="mb-6">
          <div className="text-xl font-semibold">LanVault</div>
          <div className="text-xs text-slate-400">LAN-only host console</div>
        </div>
        <nav className="flex flex-1 flex-col gap-1">
          {tabs.map(([id, label]) => (
            <button
              key={id}
              className={`rounded-lg px-3 py-2 text-left ${tab === id ? 'bg-blue-600' : 'hover:bg-vault-800'}`}
              onClick={() => setTab(id)}
            >
              {label}
            </button>
          ))}
        </nav>
        <button
          className="mt-4 rounded-lg bg-red-600 px-3 py-2 font-semibold"
          onClick={async () => {
            if (!window.confirm('Stop sharing now? Every phone is disconnected and transfers in progress are cut.')) return;
            try {
              await desktopFetch(boot, '/api/desktop/panic', { method: 'POST', body: '{}' });
            } finally {
              setStopped(true);
            }
          }}
        >
          Panic kill switch
        </button>
      </aside>

      <main className="flex-1 overflow-auto p-6">
        {error && (
          <div className="mb-4 flex items-start justify-between gap-3 rounded-lg bg-red-950 px-3 py-2 text-red-200">
            <span>{error}</span>
            <button className="text-red-300" onClick={() => setError('')} aria-label="Dismiss error">✕</button>
          </div>
        )}
        {notice && <div className="mb-4 rounded-lg bg-vault-800 px-3 py-2 text-slate-200">{notice}</div>}
        {casting && (
          <div className="mb-4 flex items-center justify-between rounded-lg bg-amber-900/60 px-4 py-3">
            <div>Casting: {casting.windowName} to {casting.deviceName}</div>
            <button className="rounded bg-amber-500 px-3 py-1 text-black" onClick={() => void stopCast()}>Stop Casting</button>
          </div>
        )}
        {Object.keys(transfers).length > 0 && (
          <section className="mb-4 rounded-lg bg-vault-800 px-3 py-2 text-sm" aria-label="Uploads from phones" aria-live="polite">
            <div className="mb-1 flex items-center justify-between">
              <span className="font-semibold">Uploads from phones</span>
              <button className="text-slate-400" onClick={() => setTransfers((current) => Object.fromEntries(Object.entries(current).filter(([, row]) => row.status === 'active')))}>
                Clear finished
              </button>
            </div>
            <ul className="max-h-40 space-y-1 overflow-auto">
              {Object.values(transfers).map((row) => {
                const pct = row.totalBytes ? Math.round((row.bytesReceived / row.totalBytes) * 100) : 100;
                return (
                  <li key={row.uploadId} className="flex justify-between gap-3">
                    <span className="truncate">{row.fileName} · {row.deviceName || 'Phone'}</span>
                    <span className="shrink-0 text-slate-400">
                      {row.status === 'active' ? `${pct}% · ${formatBytes(row.speedBps)}/s` : row.status === 'completed' ? `Done · ${formatBytes(row.totalBytes)}` : row.status}
                    </span>
                  </li>
                );
              })}
            </ul>
          </section>
        )}

        {tab === 'pair' && (
          <section className="grid gap-6 lg:grid-cols-[320px_1fr]">
            <div className="rounded-2xl bg-vault-800 p-4">
              {qr ? <img src={qr} alt="Pairing QR" className="w-full rounded-xl bg-white p-3" /> : null}
              <div className="mt-4 text-center text-3xl tracking-[0.4em]">{state.pairing.pin}</div>
              <div className="mt-2 break-all text-center text-xs text-slate-400">{state.pairing.url}</div>
              <button className="mt-4 w-full rounded-lg bg-blue-600 py-2" onClick={() => desktopFetch(boot, '/api/desktop/pair/rotate', { method: 'POST', body: '{}' }).then(() => refresh())}>
                Rotate QR / PIN
              </button>
            </div>
            <div className="rounded-2xl bg-vault-800 p-5">
              <h2 className="text-lg font-semibold">How to connect</h2>
              <ol className="mt-3 list-decimal space-y-2 pl-5 text-slate-300">
                <li>Join the same Wi-Fi, Ethernet LAN, or Windows hotspot as this PC.</li>
                <li>Scan the QR code or open the URL and enter the 6-digit PIN.</li>
                <li>Approve the phone on this PC before any files are shared.</li>
              </ol>
              {state.settings.tlsEnabled && (
                <div className="mt-4 rounded-lg bg-vault-900 p-3 text-sm text-slate-300">
                  HTTPS is on. On the phone, open the URL, accept the local certificate warning, or install/trust the LanVault certificate.
                  Fingerprint: <span className="break-all text-blue-300">{state.tlsFingerprint}</span>
                  <div className="mt-2">
                    Phones can download the certificate and install steps from{' '}
                    <span className="break-all text-blue-300">https://{state.settings.bindAddress}:{state.settings.port}/cert</span>
                  </div>
                </div>
              )}
            </div>
          </section>
        )}

        {tab === 'shares' && (
          <section>
            <div
              className="mb-4 rounded-2xl border border-dashed border-slate-600 p-6 text-center"
              onDragOver={(event) => event.preventDefault()}
              onDrop={(event) => {
                event.preventDefault();
                const file = event.dataTransfer.files[0];
                if (!file) return;
                const folderPath = window.lanvault?.pathForFile(file) ?? '';
                if (!folderPath) return;
                void addShare(folderPath, 'read-only', false, null);
              }}
            >
              Drop a Windows folder here, or
              <button
                className="ml-2 rounded bg-blue-600 px-3 py-1"
                onClick={async () => {
                  const folderPath = window.lanvault ? await window.lanvault.pickFolder() : window.prompt('Folder path');
                  if (folderPath) await addShare(folderPath, 'read-only', false, null);
                }}
              >
                Choose folder
              </button>
            </div>
            <div className="space-y-3">
              {state.shares.map((share) => (
                <div key={share.shareId} className="rounded-2xl bg-vault-800 p-4">
                  <div className="flex items-start justify-between gap-4">
                    <div>
                      <div className="font-semibold">
                        {share.displayName}
                        {!share.available && <span className="ml-2 rounded bg-amber-700 px-2 py-0.5 text-xs">Not available</span>}
                      </div>
                      <div className="text-xs text-slate-400">{share.canonicalRoot}</div>
                      {share.temporary && <div className="text-xs text-amber-300">{formatExpiry(share.expiresAt)}</div>}
                    </div>
                    <button
                      className="text-red-300"
                      onClick={() => {
                        if (!window.confirm(`Stop sharing "${share.displayName}"? Phones lose access; the files stay on this PC.`)) return;
                        void desktopFetch(boot, `/api/desktop/shares/${share.shareId}`, { method: 'DELETE' }).then(() => refresh());
                      }}
                    >
                      Remove
                    </button>
                  </div>
                  <div className="mt-3 flex flex-wrap gap-3 text-sm">
                    <select
                      className="rounded bg-vault-900 px-2 py-1"
                      value={share.permission}
                      onChange={(event) => desktopFetch(boot, `/api/desktop/shares/${share.shareId}`, {
                        method: 'PATCH',
                        body: JSON.stringify({ permission: event.target.value, allowDeleteRename: share.allowDeleteRename })
                      }).then(() => refresh())}
                    >
                      <option value="read-only">Read-Only</option>
                      <option value="drop-box">Drop-Box</option>
                      <option value="read-write">Read-Write</option>
                    </select>
                    <label className="flex items-center gap-2">
                      <input
                        type="checkbox"
                        checked={share.allowDeleteRename}
                        disabled={share.permission !== 'read-write'}
                        onChange={(event) => desktopFetch(boot, `/api/desktop/shares/${share.shareId}`, {
                          method: 'PATCH',
                          body: JSON.stringify({ allowDeleteRename: event.target.checked })
                        }).then(() => refresh())}
                      />
                      Allow Delete & Rename
                    </label>
                    <label className="flex items-center gap-2">
                      Temp minutes
                      <input
                        className="w-20 rounded bg-vault-900 px-2 py-1"
                        type="number"
                        min={0}
                        placeholder="off"
                        onBlur={(event) => {
                          const value = Number(event.target.value);
                          void desktopFetch(boot, `/api/desktop/shares/${share.shareId}`, {
                            method: 'PATCH',
                            body: JSON.stringify({ expiresInMinutes: value > 0 ? value : null })
                          }).then(() => refresh());
                        }}
                      />
                    </label>
                  </div>
                </div>
              ))}
            </div>
          </section>
        )}

        {tab === 'devices' && (
          <section className="space-y-3">
            {state.devices.length === 0 && <div className="text-slate-400">No phones are connected.</div>}
            {state.devices.map((device) => (
              <div key={device.deviceId} className="flex items-center justify-between rounded-2xl bg-vault-800 p-4">
                <div>
                  <div className="font-semibold">{device.deviceName}</div>
                  <div className="text-xs text-slate-400">{device.remoteIp} · {device.userAgent}</div>
                </div>
                <button
                  className="rounded bg-red-600 px-3 py-1"
                  onClick={() => {
                    if (!window.confirm(`Disconnect ${device.deviceName}? It will need to pair again.`)) return;
                    void desktopFetch(boot, `/api/desktop/devices/${device.deviceId}/disconnect`, { method: 'POST', body: '{}' }).then(() => refresh());
                  }}
                >
                  Disconnect Device
                </button>
              </div>
            ))}
          </section>
        )}

        {tab === 'clipboard' && (
          <section className="grid gap-4 lg:grid-cols-2">
            <div className="rounded-2xl bg-vault-800 p-4">
              <h2 className="font-semibold">LAN clipboard</h2>
              <textarea className="mt-3 h-40 w-full rounded bg-vault-900 p-3" value={clipText} onChange={(event) => setClipText(event.target.value)} />
              <div className="mt-3 flex gap-2">
                <button className="rounded bg-blue-600 px-3 py-2" onClick={() => desktopFetch(boot, '/api/desktop/clipboard', { method: 'POST', body: JSON.stringify({ text: clipText }) })}>Send to phone</button>
                <button className="rounded bg-vault-700 px-3 py-2" onClick={() => navigator.clipboard.writeText(clipboard?.text ?? clipText)}>Copy</button>
              </div>
            </div>
            <div className="rounded-2xl bg-vault-800 p-4">
              <h2 className="font-semibold">Quick notes</h2>
              <textarea className="mt-3 h-24 w-full rounded bg-vault-900 p-3" value={noteText} onChange={(event) => setNoteText(event.target.value)} />
              <button className="mt-2 rounded bg-blue-600 px-3 py-2" onClick={() => desktopFetch(boot, '/api/desktop/notes', { method: 'POST', body: JSON.stringify({ text: noteText }) }).then(() => { setNoteText(''); return refresh(); })}>Save note</button>
              <div className="mt-4 space-y-2">
                {notes.map((note) => (
                  <div key={note.id} className="rounded bg-vault-900 p-3 text-sm">
                    <div>{note.text}</div>
                    <button className="mt-2 text-red-300" onClick={() => desktopFetch(boot, `/api/desktop/notes/${note.id}`, { method: 'DELETE' }).then(() => refresh())}>Delete</button>
                  </div>
                ))}
              </div>
            </div>
          </section>
        )}

        {tab === 'cast' && (
          <section>
            <p className="mb-3 text-sm text-amber-200">Capture uses one selected window only. Do not minimize the target window — Windows stops updating minimized windows.</p>
            <div className="mb-4 flex flex-wrap gap-3">
              <select className="rounded bg-vault-800 px-3 py-2" value={castTarget} onChange={(event) => setCastTarget(event.target.value)}>
                <option value="">Select phone</option>
                {state.devices.map((device) => <option key={device.deviceId} value={device.deviceId}>{device.deviceName}</option>)}
              </select>
              <select className="rounded bg-vault-800 px-3 py-2" value={quality.resolution} onChange={(event) => setQuality({ ...quality, resolution: event.target.value as CastQuality['resolution'] })}>
                <option value="480p">480p</option>
                <option value="720p">720p</option>
                <option value="1080p">1080p</option>
              </select>
              <select className="rounded bg-vault-800 px-3 py-2" value={quality.fps} onChange={(event) => setQuality({ ...quality, fps: Number(event.target.value) as CastQuality['fps'] })}>
                <option value={15}>15 FPS</option>
                <option value={30}>30 FPS</option>
                <option value={60}>60 FPS</option>
              </select>
              <input className="w-32 rounded bg-vault-800 px-3 py-2" type="number" value={quality.maxBitrateKbps} onChange={(event) => setQuality({ ...quality, maxBitrateKbps: Number(event.target.value) })} />
              <button className="rounded bg-blue-600 px-3 py-2" onClick={() => (window.lanvault ? window.lanvault.listWindows().then(setWindows) : setError('Window listing requires the Electron host.'))}>Refresh windows</button>
            </div>
            <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
              {windows.map((source) => (
                <button key={source.id} className="rounded-2xl bg-vault-800 p-3 text-left" onClick={() => void startCast(source).catch((err) => setError(err instanceof Error ? err.message : 'Cast failed'))}>
                  <img src={source.thumbnailDataUrl} alt="" className="mb-2 w-full rounded-lg bg-black" />
                  <div className="flex items-center gap-2">
                    {source.appIconDataUrl && <img src={source.appIconDataUrl} alt="" className="h-5 w-5" />}
                    <span className="truncate">{source.name}</span>
                  </div>
                </button>
              ))}
            </div>
          </section>
        )}

        {tab === 'audit' && (
          <section>
            <input className="mb-4 w-full rounded bg-vault-800 px-3 py-2" placeholder="Search audit log" value={auditSearch} onChange={(event) => setAuditSearch(event.target.value)} />
            <div className="overflow-hidden rounded-2xl bg-vault-800">
              <table className="w-full text-left text-sm">
                <thead className="bg-vault-900 text-slate-400">
                  <tr>
                    <th className="px-3 py-2">Time</th>
                    <th className="px-3 py-2">Action</th>
                    <th className="px-3 py-2">Device</th>
                    <th className="px-3 py-2">Target</th>
                  </tr>
                </thead>
                <tbody>
                  {audit.map((event) => (
                    <tr key={event.id} className="border-t border-slate-800">
                      <td className="px-3 py-2">{new Date(event.timestamp).toLocaleString()}</td>
                      <td className="px-3 py-2">{event.action}</td>
                      <td className="px-3 py-2">{event.deviceName ?? '—'} {event.remoteIp ?? ''}</td>
                      <td className="px-3 py-2">{event.target ?? '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        )}

        {tab === 'settings' && (
          <section className="max-w-3xl space-y-4">
            <label className="block">
              Bind adapter
              <select
                className="mt-1 w-full rounded bg-vault-800 px-3 py-2"
                value={state.settings.bindAddress}
                onChange={(event) => void restartWith({ bindAddress: event.target.value })}
              >
                {state.adapters.map((adapter) => (
                  <option key={`${adapter.name}-${adapter.address}`} value={adapter.address}>
                    {adapter.name} · {adapter.address} · {adapter.kind}
                  </option>
                ))}
              </select>
            </label>
            <label className="block">
              Port
              <input
                className="mt-1 w-full rounded bg-vault-800 px-3 py-2"
                type="number"
                min={1024}
                max={65535}
                defaultValue={state.settings.port}
                onBlur={(event) => {
                  const port = Number(event.target.value);
                  if (port === state.settings.port) return;
                  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
                    setError('Use a port between 1024 and 65535.');
                    event.target.value = String(state.settings.port);
                    return;
                  }
                  void restartWith({ port });
                }}
              />
            </label>
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={state.settings.tlsEnabled} onChange={(event) => void restartWith({ tlsEnabled: event.target.checked })} />
              Enable local HTTPS / WSS
            </label>
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={state.settings.windowCastEnabled}
                onChange={(event) => desktopFetch(boot, '/api/desktop/settings', { method: 'PATCH', body: JSON.stringify({ windowCastEnabled: event.target.checked }) }).then(() => refresh())}
              />
              Enable specific-window casting (off by default)
            </label>
            <label className="block">
              Idle timeout minutes
              <input
                className="mt-1 w-full rounded bg-vault-800 px-3 py-2"
                type="number"
                defaultValue={Math.round(state.settings.idleTimeoutMs / 60000)}
                onBlur={(event) => desktopFetch(boot, '/api/desktop/settings', { method: 'PATCH', body: JSON.stringify({ idleTimeoutMs: Number(event.target.value) * 60000 }) }).then(() => refresh())}
              />
            </label>
            {firewall && (
              <div className="rounded-2xl bg-vault-800 p-4">
                <h2 className="font-semibold">Windows Firewall (Private profile only)</h2>
                <p className="mt-2 text-sm text-slate-300">{firewall.notes.join(' ')}</p>
                {profile?.category === 'Public' && (
                  <p className="mt-3 rounded bg-amber-900/60 p-3 text-sm text-amber-100">
                    Windows treats "{profile.name ?? 'this network'}" as a Public network, so phones can't reach LanVault. On a network you trust, open
                    Windows Settings, Network &amp; internet, pick this connection and set the network profile to Private.
                  </p>
                )}
                {profile?.category && profile.category !== 'Public' && (
                  <p className="mt-3 text-sm text-slate-400">Network profile: {profile.category}</p>
                )}
                <p className="mt-3 text-xs text-slate-400">Manual command for an elevated PowerShell window:</p>
                <pre className="mt-1 overflow-auto rounded bg-vault-900 p-3 text-xs">{firewall.createCommand}</pre>
                <div className="mt-3 flex gap-2">
                  <button className="rounded bg-blue-600 px-3 py-2" onClick={() => void applyFirewall('create')}>Create Private rule</button>
                  <button className="rounded bg-vault-700 px-3 py-2" onClick={() => void applyFirewall('remove')}>Remove rule</button>
                </div>
              </div>
            )}
          </section>
        )}
      </main>

      {stopped && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4">
          <div className="w-full max-w-lg rounded-2xl bg-vault-800 p-6">
            <h2 className="text-xl font-semibold">Sharing is stopped</h2>
            <p className="mt-3 text-slate-300">All phones were disconnected and the LAN server is off.</p>
            {window.lanvault ? (
              <button
                className="mt-5 rounded bg-blue-600 px-4 py-2"
                onClick={() => void window.lanvault!.restartServer({}).then(() => window.location.reload())}
              >
                Start sharing again
              </button>
            ) : (
              <p className="mt-3 text-sm text-slate-400">Restart LanVault to share again.</p>
            )}
          </div>
        </div>
      )}

      {!stopped && pending && (
        <div className="fixed inset-0 flex items-center justify-center bg-black/70 p-4">
          <div className="w-full max-w-lg rounded-2xl bg-vault-800 p-6">
            <h2 className="text-xl font-semibold">Approve this phone?</h2>
            {pendingCount > 1 && <p className="mt-1 text-sm text-slate-400">{pendingCount - 1} more waiting after this one.</p>}
            <p className="mt-3 text-slate-300">{pending.deviceName}</p>
            <p className="text-sm text-slate-400">{pending.remoteIp}</p>
            <p className="mt-2 break-all text-xs text-slate-500">{pending.userAgent}</p>
            <div className="mt-5 flex justify-end gap-2">
              <button className="rounded bg-vault-700 px-4 py-2" onClick={() => desktopFetch(boot, '/api/desktop/pair/deny', { method: 'POST', body: JSON.stringify({ requestId: pending.requestId }) }).then(() => refresh())}>Deny</button>
              <button className="rounded bg-blue-600 px-4 py-2" onClick={() => desktopFetch(boot, '/api/desktop/pair/approve', { method: 'POST', body: JSON.stringify({ requestId: pending.requestId }) }).then(() => refresh())}>Approve</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
