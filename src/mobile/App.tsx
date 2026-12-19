import { useCallback, useEffect, useRef, useState } from 'react';
import type { ClipboardState, DirectoryEntry, NoteRecord, PublicShare } from '../shared/types.js';
import type { CastSignalPayload, ServerWsMessage } from '../shared/ws-contract.js';
import { MobileCastViewer } from '../cast/MobileCastViewer.js';
import { copyText } from './clipboard.js';
import { uploadFile } from './upload.js';

type Screen = 'pair' | 'shares' | 'browse' | 'clipboard' | 'preview';

const PAGE_SIZE = 500;
const PREVIEW_BYTES = 512 * 1024;

function formatSize(size: number | null): string {
  if (size == null) return '';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = size;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return unit === 0 ? `${size} B` : `${value.toFixed(1)} ${units[unit]}`;
}

type ConflictMode = 'keep-both' | 'overwrite' | 'skip';

interface Transfer {
  id: number;
  file: File;
  shareId: string;
  relativeDir: string;
  conflictMode: ConflictMode;
  sent: number;
  status: 'queued' | 'uploading' | 'done' | 'skipped' | 'failed' | 'cancelled';
  error?: string;
}

interface NavState {
  screen: Screen;
  shareId?: string;
  path?: string;
}

function joinPath(...parts: string[]): string {
  return parts.filter(Boolean).join('/');
}

export function App() {
  const [screen, setScreen] = useState<Screen>('pair');
  const [deviceName, setDeviceName] = useState('Phone');
  const [pin, setPin] = useState('');
  const [status, setStatus] = useState('Connect to this PC on the local network.');
  const [shares, setShares] = useState<PublicShare[]>([]);
  const [share, setShare] = useState<PublicShare | null>(null);
  const [path, setPath] = useState('');
  const [entries, setEntries] = useState<DirectoryEntry[]>([]);
  const [preview, setPreview] = useState<DirectoryEntry | null>(null);
  const [previewText, setPreviewText] = useState('');
  const [clipboard, setClipboard] = useState<ClipboardState | null>(null);
  const [clipDraft, setClipDraft] = useState('');
  const [notes, setNotes] = useState<NoteRecord[]>([]);
  const [noteDraft, setNoteDraft] = useState('');
  const [progress, setProgress] = useState('');
  const [error, setError] = useState('');
  const [castActive, setCastActive] = useState(false);
  const [castWindow, setCastWindow] = useState<string>();
  const [total, setTotal] = useState(0);
  const [pairing, setPairing] = useState(false);
  const wsRef = useRef<WebSocket | null>(null);
  const castListeners = useRef(new Set<(payload: CastSignalPayload) => void>());
  const castBacklog = useRef<CastSignalPayload[]>([]);
  const [transfers, setTransfers] = useState<Transfer[]>([]);
  const transfersRef = useRef<Transfer[]>([]);
  const controllers = useRef(new Map<number, AbortController>());
  const runningQueue = useRef(false);
  const nextTransferId = useRef(1);
  const sharesRef = useRef<PublicShare[]>([]);

  // Read the pairing token once and drop it from the address bar, so a reload
  // or a bookmark never starts a new pairing request.
  const [token] = useState(() => {
    const value = new URLSearchParams(location.search).get('t') ?? '';
    if (value) history.replaceState(null, '', location.pathname);
    return value;
  });

  const [busy, setBusy] = useState('');

  async function api<T>(url: string, init?: RequestInit): Promise<T> {
    const response = await fetch(url, { credentials: 'include', ...init });
    let data: (T & { error?: { message: string } }) | null = null;
    try {
      data = (await response.json()) as T & { error?: { message: string } };
    } catch {
      data = null;
    }
    if (!response.ok || data === null) throw new Error(data?.error?.message ?? `Request failed (${response.status})`);
    return data;
  }

  async function loadShares(push = false) {
    const list = await api<PublicShare[]>('/api/shares');
    setShares(list);
    sharesRef.current = list;
    setScreen((current) => (current === 'pair' || current === 'shares' ? 'shares' : current));
    if (push) history.pushState({ screen: 'shares' } satisfies NavState, '');
  }

  function showShares() {
    setShare(null);
    setScreen('shares');
    history.pushState({ screen: 'shares' } satisfies NavState, '');
  }

  async function openShare(next: PublicShare, nextPath = '', push = true) {
    if (push) history.pushState({ screen: 'browse', shareId: next.shareId, path: nextPath } satisfies NavState, '');
    setBusy('Opening folder…');
    setError('');
    try {
      setShare(next);
      setPath(nextPath);
      if (!next.canList) {
        setEntries([]);
        setScreen('browse');
        return;
      }
      const body = await api<{ entries: DirectoryEntry[]; total?: number }>(
        `/api/shares/${next.shareId}/list?path=${encodeURIComponent(nextPath)}&limit=${PAGE_SIZE}`
      );
      setEntries(body.entries);
      setTotal(body.total ?? body.entries.length);
      setScreen('browse');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not open folder');
    } finally {
      setBusy('');
    }
  }

  // The phone's back button walks back through folders instead of leaving the app.
  useEffect(() => {
    const onPop = (event: PopStateEvent) => {
      const state = event.state as NavState | null;
      if (!state || state.screen === 'shares') {
        setShare(null);
        setScreen('shares');
        return;
      }
      if (state.screen === 'browse' && state.shareId) {
        const target = sharesRef.current.find((item) => item.shareId === state.shareId);
        if (target) void openShare(target, state.path ?? '', false);
        return;
      }
      setScreen(state.screen);
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  useEffect(() => {
    void api('/api/session/me')
      .then(() => {
        history.replaceState({ screen: 'shares' } satisfies NavState, '');
        return loadShares();
      })
      .catch(() => {
        setScreen('pair');
        if (token) void pair();
      });
  }, []);

  const subscribeCast = useCallback((listener: (payload: CastSignalPayload) => void) => {
    castListeners.current.add(listener);
    // The offer can arrive before the viewer has mounted; hand it over now.
    for (const payload of castBacklog.current.splice(0)) listener(payload);
    return () => {
      castListeners.current.delete(listener);
    };
  }, []);

  const paired = screen !== 'pair';

  useEffect(() => {
    if (!paired) return;
    let closed = false;
    let retry = 0;
    let retryTimer: number | null = null;

    const connect = () => {
      const socket = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
      wsRef.current = socket;
      socket.onopen = () => {
        retry = 0;
      };
      socket.onmessage = (event) => {
        let message: ServerWsMessage;
        try {
          message = JSON.parse(String(event.data)) as ServerWsMessage;
        } catch {
          return;
        }
        if (message.type === 'session:revoked' || message.type === 'server:panic') {
          closed = true;
          setScreen('pair');
          setStatus('Disconnected by the PC.');
        }
        if (message.type === 'shares:updated') void loadShares().catch(() => undefined);
        if (message.type === 'clipboard:updated') {
          setClipboard({
            text: message.text,
            updatedAt: message.updatedAt,
            source: message.source,
            deviceId: null,
            deviceName: message.deviceName
          });
          setClipDraft(message.text);
        }
        if (message.type === 'notes:updated') void api<NoteRecord[]>('/api/notes').then(setNotes).catch(() => undefined);
        if (message.type === 'transfer:progress') {
          const pct = message.progress.totalBytes ? Math.round((message.progress.bytesReceived / message.progress.totalBytes) * 100) : 0;
          setProgress(`${message.progress.fileName} ${pct}%`);
        }
        if (message.type === 'cast:state') {
          if (!message.active) castBacklog.current = [];
          setCastActive(message.active);
          setCastWindow(message.windowName);
        }
        if (message.type === 'cast:signal') {
          if (castListeners.current.size === 0) castBacklog.current.push(message.payload);
          for (const listener of castListeners.current) listener(message.payload);
        }
      };
      socket.onclose = (event) => {
        if (closed) return;
        if (event.code === 4000 || event.code === 4001) return;
        retry += 1;
        retryTimer = window.setTimeout(connect, Math.min(15_000, 500 * 2 ** Math.min(retry, 5)));
      };
    };

    connect();
    const wake = () => {
      if (document.visibilityState === 'visible' && wsRef.current?.readyState === WebSocket.CLOSED && !closed) {
        if (retryTimer !== null) window.clearTimeout(retryTimer);
        retry = 0;
        connect();
      }
    };
    document.addEventListener('visibilitychange', wake);
    return () => {
      closed = true;
      document.removeEventListener('visibilitychange', wake);
      if (retryTimer !== null) window.clearTimeout(retryTimer);
      wsRef.current?.close();
      wsRef.current = null;
    };
  }, [paired]);

  async function pair() {
    if (pairing) return;
    setPairing(true);
    setError('');
    setStatus('Sending the request to the PC…');
    try {
      const response = await fetch('/api/pair/request', {
        method: 'POST',
        credentials: 'include',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          deviceName,
          token: token || undefined,
          pin: token ? undefined : pin
        })
      });
      const body = (await response.json().catch(() => ({}))) as { requestId?: string; error?: { message: string } };
      if (!response.ok || !body.requestId) {
        setError(body.error?.message ?? 'Pairing failed.');
        setStatus('Connect to this PC on the local network.');
        return;
      }
      setStatus('Waiting for approval on the PC…');
      let failures = 0;
      for (;;) {
        let poll: Response;
        try {
          poll = await fetch(`/api/pair/status/${encodeURIComponent(body.requestId)}?wait=1`, { credentials: 'include' });
        } catch {
          failures += 1;
          if (failures >= 5) {
            setError('Lost the connection to the PC. Check the Wi-Fi and try again.');
            return;
          }
          await new Promise((resolve) => setTimeout(resolve, 1000 * failures));
          continue;
        }
        const state = (await poll.json().catch(() => ({}))) as { status?: string; error?: { message: string } };
        if (!poll.ok) {
          setError(state.error?.message ?? 'The pairing request is no longer valid. Request access again.');
          setStatus('Connect to this PC on the local network.');
          return;
        }
        failures = 0;
        if (state.status === 'approved') {
          setStatus('Approved. Opening shares…');
          await loadShares();
          return;
        }
        if (state.status === 'denied' || state.status === 'expired') {
          setStatus(`Pairing ${state.status}.`);
          return;
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Pairing failed.');
    } finally {
      setPairing(false);
    }
  }

  async function openPreview(entry: DirectoryEntry) {
    setPreview(entry);
    setPreviewText('');
    setScreen('preview');
    history.pushState({ screen: 'preview' } satisfies NavState, '');
    if (entry.mimeType?.startsWith('text/') || entry.mimeType?.includes('json')) {
      const response = await fetch(`/api/shares/${share!.shareId}/preview?path=${encodeURIComponent(entry.relativePath)}`, {
        credentials: 'include',
        headers: { range: `bytes=0-${PREVIEW_BYTES - 1}` }
      });
      const text = await response.text();
      const cut = (entry.size ?? 0) > PREVIEW_BYTES;
      setPreviewText(cut ? `${text}\n\n… Showing the first 512 KB. Use Save to get the whole file.` : text);
    }
  }

  function updateTransfer(id: number, patch: Partial<Transfer>) {
    transfersRef.current = transfersRef.current.map((item) => (item.id === id ? { ...item, ...patch } : item));
    setTransfers(transfersRef.current);
  }

  async function ensureFolder(shareId: string, parent: string, name: string, made: Set<string>) {
    const full = joinPath(parent, name);
    if (made.has(full)) return;
    const res = await fetch(`/api/shares/${shareId}/mkdir`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: parent, name })
    });
    if (!res.ok && res.status !== 409) {
      const body = (await res.json().catch(() => ({}))) as { error?: { message: string } };
      throw new Error(body.error?.message ?? `Could not create folder ${name}`);
    }
    made.add(full);
  }

  async function runQueue() {
    if (runningQueue.current) return;
    runningQueue.current = true;
    try {
      for (;;) {
        const item = transfersRef.current.find((entry) => entry.status === 'queued');
        if (!item) break;
        const controller = new AbortController();
        controllers.current.set(item.id, controller);
        updateTransfer(item.id, { status: 'uploading', sent: 0, error: undefined });
        try {
          const result = await uploadFile({
            shareId: item.shareId,
            relativeDir: item.relativeDir,
            file: item.file,
            conflictMode: item.conflictMode,
            signal: controller.signal,
            onProgress: (sent) => updateTransfer(item.id, { sent })
          });
          updateTransfer(item.id, { status: result === 'skipped' ? 'skipped' : 'done', sent: item.file.size });
        } catch (err) {
          if (controller.signal.aborted) {
            updateTransfer(item.id, { status: 'cancelled' });
          } else {
            updateTransfer(item.id, { status: 'failed', error: err instanceof Error ? err.message : 'Upload failed' });
          }
        } finally {
          controllers.current.delete(item.id);
        }
      }
    } finally {
      runningQueue.current = false;
    }
    const current = share;
    if (current?.canList) await openShare(current, path, false).catch(() => undefined);
  }

  async function enqueue(files: FileList | null, conflictMode: ConflictMode) {
    if (!share || !files || files.length === 0) return;
    setError('');
    const made = new Set<string>();
    const added: Transfer[] = [];
    try {
      for (const file of Array.from(files)) {
        // Folder picks carry "folder/sub/file.ext" in webkitRelativePath.
        const folders = (file.webkitRelativePath || '').split('/').slice(0, -1);
        let dir = path;
        for (const folder of folders) {
          await ensureFolder(share.shareId, dir, folder, made);
          dir = joinPath(dir, folder);
        }
        added.push({
          id: nextTransferId.current++,
          file,
          shareId: share.shareId,
          relativeDir: dir,
          conflictMode,
          sent: 0,
          status: 'queued'
        });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Upload failed');
    }
    transfersRef.current = [...transfersRef.current.filter((item) => item.status === 'queued' || item.status === 'uploading' || item.status === 'failed'), ...added];
    setTransfers(transfersRef.current);
    void runQueue();
  }

  function cancelTransfer(id: number) {
    const controller = controllers.current.get(id);
    if (controller) {
      controller.abort();
    } else {
      updateTransfer(id, { status: 'cancelled' });
    }
  }

  function retryTransfer(id: number) {
    updateTransfer(id, { status: 'queued', error: undefined, sent: 0 });
    void runQueue();
  }

  async function makeFolder() {
    if (!share) return;
    const name = window.prompt('New folder name')?.trim();
    if (!name) return;
    try {
      await api(`/api/shares/${share.shareId}/mkdir`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path, name })
      });
      if (share.canList) await openShare(share, path, false);
      else setProgress(`Folder "${name}" created`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not create the folder');
    }
  }

  async function renameEntry(entry: DirectoryEntry) {
    if (!share) return;
    const newName = window.prompt('New name', entry.name)?.trim();
    if (!newName || newName === entry.name) return;
    try {
      await api(`/api/shares/${share.shareId}/rename`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: entry.relativePath, newName })
      });
      await openShare(share, path, false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Rename failed');
    }
  }

  async function deleteEntry(entry: DirectoryEntry) {
    if (!share) return;
    const what = entry.kind === 'directory' ? `the folder "${entry.name}" and everything in it` : `"${entry.name}"`;
    if (!window.confirm(`Delete ${what} from the PC? This can't be undone.`)) return;
    try {
      await api(`/api/shares/${share.shareId}/entry?path=${encodeURIComponent(entry.relativePath)}`, { method: 'DELETE' });
      await openShare(share, path, false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Delete failed');
    }
  }

  async function deleteNote(id: string) {
    try {
      await api(`/api/notes/${id}`, { method: 'DELETE' });
      setNotes((current) => current.filter((note) => note.id !== id));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not delete the note');
    }
  }

  if (screen === 'pair') {
    return (
      <main className="mx-auto max-w-md px-4 py-8">
        <h1 className="text-3xl font-semibold">LanVault</h1>
        <p className="mt-2 text-slate-300">{status}</p>
        <label className="mt-6 block text-sm">Device name</label>
        <input className="mt-1 w-full rounded-xl bg-vault-800 px-3 py-3" value={deviceName} onChange={(event) => setDeviceName(event.target.value)} />
        {!token && (
          <>
            <label className="mt-4 block text-sm">6-digit PIN</label>
            <input className="mt-1 w-full rounded-xl bg-vault-800 px-3 py-3" inputMode="numeric" maxLength={6} value={pin} onChange={(event) => setPin(event.target.value)} />
          </>
        )}
        <button className="mt-5 w-full rounded-xl bg-blue-600 py-3 font-semibold disabled:opacity-60" disabled={pairing} onClick={() => void pair()}>
          {pairing ? 'Waiting for the PC…' : 'Request access'}
        </button>
        {error && <p className="mt-3 text-red-300">{error}</p>}
      </main>
    );
  }

  const activeTransfers = transfers.filter((item) => item.status !== 'done' && item.status !== 'skipped' && item.status !== 'cancelled');
  const finishedCount = transfers.filter((item) => item.status === 'done').length;

  return (
    <div className="mx-auto min-h-full max-w-3xl pb-24">
      <header className="sticky top-0 z-10 flex items-center justify-between bg-vault-950/95 px-4 py-3">
        <div className="min-w-0">
          <div className="font-semibold">LanVault</div>
          <div className="truncate text-xs text-slate-400">{share ? share.displayName : 'Shared folders'}</div>
        </div>
        <button className="min-h-11 px-2 text-sm text-slate-300" onClick={showShares}>Shares</button>
      </header>

      <div aria-live="polite">
        {busy && <div className="mx-4 mt-3 rounded-xl bg-vault-800 px-3 py-2 text-sm">{busy}</div>}
        {progress && <div className="mx-4 mt-3 rounded-xl bg-vault-800 px-3 py-2 text-sm">{progress}</div>}
      </div>
      {error && (
        <div role="alert" className="mx-4 mt-3 flex items-start justify-between gap-3 rounded-xl bg-red-950 px-3 py-2 text-sm text-red-200">
          <span>{error}</span>
          <button className="min-h-8 px-1" aria-label="Dismiss error" onClick={() => setError('')}>✕</button>
        </div>
      )}

      {transfers.length > 0 && (
        <section className="mx-4 mt-3 rounded-xl bg-vault-800 p-3 text-sm" aria-label="Uploads">
          <div className="mb-2 flex items-center justify-between">
            <span className="font-semibold">
              Uploads{finishedCount > 0 ? ` · ${finishedCount} done` : ''}
            </span>
            {activeTransfers.length === 0 && (
              <button className="min-h-8 text-slate-300" onClick={() => { transfersRef.current = []; setTransfers([]); }}>Clear</button>
            )}
          </div>
          <ul className="max-h-60 space-y-2 overflow-auto">
            {transfers.map((item) => {
              const pct = item.file.size ? Math.round((item.sent / item.file.size) * 100) : 100;
              return (
                <li key={item.id} className="flex items-center gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="truncate">{item.file.webkitRelativePath || item.file.name}</div>
                    <div className="text-xs text-slate-400">
                      {item.status === 'uploading' && `${pct}% of ${formatSize(item.file.size)}`}
                      {item.status === 'queued' && 'Waiting'}
                      {item.status === 'done' && 'Uploaded'}
                      {item.status === 'skipped' && 'Skipped, already there'}
                      {item.status === 'cancelled' && 'Cancelled'}
                      {item.status === 'failed' && (item.error ?? 'Failed')}
                    </div>
                    {item.status === 'uploading' && (
                      <div className="mt-1 h-1 rounded bg-vault-950" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
                        <div className="h-1 rounded bg-blue-500" style={{ width: `${pct}%` }} />
                      </div>
                    )}
                  </div>
                  {(item.status === 'queued' || item.status === 'uploading') && (
                    <button className="min-h-11 px-2 text-red-300" aria-label={`Cancel ${item.file.name}`} onClick={() => cancelTransfer(item.id)}>Cancel</button>
                  )}
                  {(item.status === 'failed' || item.status === 'cancelled') && (
                    <button className="min-h-11 px-2 text-blue-300" aria-label={`Retry ${item.file.name}`} onClick={() => retryTransfer(item.id)}>Retry</button>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      )}

      {screen === 'shares' && (
        <div className="space-y-3 p-4">
          {shares.length === 0 && (
            <p className="rounded-2xl bg-vault-800 p-4 text-slate-300">
              No folders are shared yet. On the PC, open LanVault, go to Shares and choose a folder.
            </p>
          )}
          {shares.map((item) => (
            <button key={item.shareId} className="w-full rounded-2xl bg-vault-800 p-4 text-left" onClick={() => void openShare(item)}>
              <div className="font-semibold">{item.displayName}</div>
              <div className="text-xs text-slate-400">
                {item.permission === 'read-only' ? 'View and download' : item.permission === 'drop-box' ? 'Upload only' : 'View, download and upload'}
              </div>
            </button>
          ))}
        </div>
      )}

      {screen === 'browse' && share && (
        <div className="p-4">
          <div className="mb-3 flex items-center justify-between gap-2 text-sm text-slate-400">
            <button
              className="min-h-11 min-w-0 truncate text-left"
              aria-label={path ? 'Up one folder' : 'Folder root'}
              onClick={() => {
                if (!path) return;
                void openShare(share, path.split('/').slice(0, -1).join('/'));
              }}
            >
              {path ? `‹ ${path}` : '/'}
            </button>
            <div className="flex shrink-0 gap-3">
              {share.canUpload && <button className="min-h-11 text-blue-300" onClick={() => void makeFolder()}>New folder</button>}
              {share.canDownload && (
                <a className="flex min-h-11 items-center text-blue-300" href={`/api/shares/${share.shareId}/zip?path=${encodeURIComponent(path)}`}>
                  ZIP
                </a>
              )}
            </div>
          </div>
          {share.canUpload && (
            <div className="mb-4 flex flex-wrap gap-2">
              <label className="min-h-11 flex-1 cursor-pointer rounded-xl bg-blue-600 py-3 text-center text-sm">
                Upload files
                <input hidden type="file" multiple onChange={(event) => { void enqueue(event.target.files, 'keep-both'); event.target.value = ''; }} />
              </label>
              <label className="min-h-11 flex-1 cursor-pointer rounded-xl bg-vault-800 py-3 text-center text-sm">
                Upload folder
                <input
                  hidden
                  type="file"
                  multiple
                  {...({ webkitdirectory: '' } as Record<string, string>)}
                  onChange={(event) => { void enqueue(event.target.files, 'keep-both'); event.target.value = ''; }}
                />
              </label>
              {share.canDeleteRename && (
                <label className="min-h-11 flex-1 cursor-pointer rounded-xl bg-vault-800 py-3 text-center text-sm">
                  Replace existing
                  <input hidden type="file" multiple onChange={(event) => { void enqueue(event.target.files, 'overwrite'); event.target.value = ''; }} />
                </label>
              )}
              {share.canList && (
                <label className="min-h-11 flex-1 cursor-pointer rounded-xl bg-vault-800 py-3 text-center text-sm">
                  Skip existing
                  <input hidden type="file" multiple onChange={(event) => { void enqueue(event.target.files, 'skip'); event.target.value = ''; }} />
                </label>
              )}
            </div>
          )}
          {share.permission === 'drop-box' && <p className="text-slate-400">This folder is upload-only. Existing files stay hidden.</p>}
          {share.canList && entries.length === 0 && !busy && <p className="rounded-2xl bg-vault-800 p-4 text-slate-400">This folder is empty.</p>}
          <ul className="space-y-2">
            {entries.map((entry) => (
              <li key={entry.relativePath} className="flex items-center justify-between rounded-2xl bg-vault-800 px-4 py-2">
                <button
                  className="min-h-11 min-w-0 flex-1 text-left"
                  onClick={() => (entry.kind === 'directory' ? void openShare(share, entry.relativePath) : void openPreview(entry))}
                >
                  <div className="truncate">
                    <span aria-hidden="true">{entry.kind === 'directory' ? '📁' : entry.mimeType?.startsWith('image/') ? '🖼️' : '📄'} </span>
                    <span className="sr-only">{entry.kind === 'directory' ? 'Folder: ' : 'File: '}</span>
                    {entry.name}
                  </div>
                  <div className="text-xs text-slate-400">{formatSize(entry.size)}</div>
                </button>
                <div className="ml-2 flex shrink-0 items-center gap-3 text-sm">
                  {share.canDownload && entry.kind === 'file' && (
                    <a className="flex min-h-11 items-center text-blue-300" aria-label={`Save ${entry.name}`} href={`/api/shares/${share.shareId}/download?path=${encodeURIComponent(entry.relativePath)}`}>
                      Save
                    </a>
                  )}
                  {share.canDeleteRename && (
                    <>
                      <button className="min-h-11 text-slate-300" aria-label={`Rename ${entry.name}`} onClick={() => void renameEntry(entry)}>Rename</button>
                      <button className="min-h-11 text-red-300" aria-label={`Delete ${entry.name}`} onClick={() => void deleteEntry(entry)}>Delete</button>
                    </>
                  )}
                </div>
              </li>
            ))}
          </ul>
          {entries.length < total && (
            <button
              className="mt-3 min-h-11 w-full rounded-xl bg-vault-800 py-3 text-sm"
              onClick={() =>
                void api<{ entries: DirectoryEntry[] }>(
                  `/api/shares/${share.shareId}/list?path=${encodeURIComponent(path)}&offset=${entries.length}&limit=${PAGE_SIZE}`
                ).then((body) => setEntries((current) => [...current, ...body.entries]))
              }
            >
              Show more ({total - entries.length} left)
            </button>
          )}
        </div>
      )}

      {screen === 'preview' && share && preview && (
        <div className="p-4">
          <button className="mb-3 min-h-11 text-blue-300" onClick={() => history.back()}>‹ Back</button>
          <h2 className="mb-3 break-all font-semibold">{preview.name}</h2>
          {preview.mimeType?.startsWith('image/') && (
            <img loading="lazy" className="w-full rounded-xl" src={`/api/shares/${share.shareId}/preview?path=${encodeURIComponent(preview.relativePath)}`} alt={preview.name} />
          )}
          {preview.mimeType?.startsWith('video/') && (
            <video className="w-full rounded-xl" controls playsInline src={`/api/shares/${share.shareId}/file?path=${encodeURIComponent(preview.relativePath)}`} />
          )}
          {preview.mimeType?.startsWith('audio/') && (
            <audio className="w-full" controls src={`/api/shares/${share.shareId}/file?path=${encodeURIComponent(preview.relativePath)}`} />
          )}
          {preview.mimeType === 'application/pdf' && (
            <iframe title={preview.name} className="h-[70vh] w-full rounded-xl bg-white" src={`/api/shares/${share.shareId}/preview?path=${encodeURIComponent(preview.relativePath)}`} />
          )}
          {!preview.previewable && <p className="text-slate-400">No preview for this kind of file. Use Save to download it.</p>}
          {previewText && <pre className="overflow-auto whitespace-pre-wrap break-words rounded-xl bg-vault-800 p-3 text-xs">{previewText}</pre>}
          {share.canDownload && (
            <a className="mt-4 flex min-h-11 items-center justify-center rounded-xl bg-blue-600 text-sm" href={`/api/shares/${share.shareId}/download?path=${encodeURIComponent(preview.relativePath)}`}>
              Save to phone
            </a>
          )}
        </div>
      )}

      {screen === 'clipboard' && (
        <div className="space-y-4 p-4">
          <label className="block text-sm text-slate-300" htmlFor="clip">Shared clipboard</label>
          <textarea id="clip" className="h-32 w-full rounded-xl bg-vault-800 p-3" value={clipDraft} onChange={(event) => setClipDraft(event.target.value)} />
          <div className="flex gap-2">
            <button
              className="min-h-11 rounded-xl bg-blue-600 px-4 py-2"
              onClick={() =>
                void api('/api/clipboard', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: clipDraft }) })
                  .then(() => setProgress('Sent to the PC'))
                  .catch((err) => setError(err instanceof Error ? err.message : 'Could not send'))
              }
            >
              Send to PC
            </button>
            <button className="min-h-11 rounded-xl bg-vault-800 px-4 py-2" onClick={() => void copyText(clipboard?.text ?? clipDraft).then((ok) => setProgress(ok ? 'Copied' : 'Select the text and copy it by hand'))}>Copy</button>
          </div>
          <label className="block text-sm text-slate-300" htmlFor="note">Quick note</label>
          <textarea id="note" className="h-24 w-full rounded-xl bg-vault-800 p-3" value={noteDraft} onChange={(event) => setNoteDraft(event.target.value)} />
          <button
            className="min-h-11 rounded-xl bg-blue-600 px-4 py-2"
            onClick={() =>
              void api('/api/notes', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: noteDraft }) })
                .then(() => {
                  setNoteDraft('');
                  return api<NoteRecord[]>('/api/notes').then(setNotes);
                })
                .catch((err) => setError(err instanceof Error ? err.message : 'Could not save the note'))
            }
          >
            Save note
          </button>
          {notes.length === 0 && <p className="text-sm text-slate-400">No notes yet.</p>}
          <ul className="space-y-2">
            {notes.map((note) => (
              <li key={note.id} className="flex items-start justify-between gap-3 rounded-xl bg-vault-800 p-3 text-sm">
                <span className="whitespace-pre-wrap break-words">{note.text}</span>
                <button className="min-h-8 shrink-0 text-red-300" aria-label="Delete note" onClick={() => void deleteNote(note.id)}>Delete</button>
              </li>
            ))}
          </ul>
        </div>
      )}

      <nav className="fixed bottom-0 left-0 right-0 grid grid-cols-3 border-t border-slate-800 bg-vault-950" aria-label="Main">
        <button className="min-h-12 py-3" onClick={showShares}>Files</button>
        <button
          className="min-h-12 py-3"
          onClick={() => {
            void api<ClipboardState>('/api/clipboard').then((state) => {
              setClipboard(state);
              setClipDraft(state.text);
            });
            void api<NoteRecord[]>('/api/notes').then(setNotes);
            setScreen('clipboard');
            history.pushState({ screen: 'clipboard' } satisfies NavState, '');
          }}
        >
          Clipboard
        </button>
        <button
          className="min-h-12 py-3"
          onClick={() => {
            if (!window.confirm('Disconnect this phone? You will need to pair it again.')) return;
            void fetch('/api/session/logout', { method: 'POST', credentials: 'include' }).then(() => setScreen('pair'));
          }}
        >
          Disconnect
        </button>
      </nav>

      <MobileCastViewer
        active={castActive}
        windowName={castWindow}
        subscribe={subscribeCast}
        send={(payload) => wsRef.current?.send(JSON.stringify({ type: 'cast:signal', payload }))}
        onStop={() => wsRef.current?.send(JSON.stringify({ type: 'cast:stop' }))}
      />
    </div>
  );
}
