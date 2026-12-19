import { useEffect, useMemo, useState } from 'react';
import type { ClipboardState, DirectoryEntry, NoteRecord, PublicShare } from '../shared/types.js';
import type { CastSignalPayload, ServerWsMessage } from '../shared/ws-contract.js';
import { MobileCastViewer } from '../cast/MobileCastViewer.js';
import { copyText } from './clipboard.js';
import { uploadFile } from './upload.js';

type Screen = 'pair' | 'shares' | 'browse' | 'clipboard' | 'preview';

function formatSize(size: number | null): string {
  if (size == null) return '';
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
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
  const [castSignal, setCastSignal] = useState<CastSignalPayload | null>(null);
  const [ws, setWs] = useState<WebSocket | null>(null);

  const token = useMemo(() => new URLSearchParams(location.search).get('t') ?? '', []);
  const pairStarted = useMemo(() => ({ current: false }), []);

  const [busy, setBusy] = useState('');

  async function api<T>(url: string, init?: RequestInit): Promise<T> {
    const response = await fetch(url, { credentials: 'include', ...init });
    const data = await response.json() as T & { error?: { message: string } };
    if (!response.ok) throw new Error(data.error?.message ?? 'Request failed');
    return data;
  }

  async function loadShares() {
    const list = await api<PublicShare[]>('/api/shares');
    setShares(list);
    setScreen('shares');
  }

  async function openShare(next: PublicShare, nextPath = '') {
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
      const body = await api<{ entries: DirectoryEntry[] }>(`/api/shares/${next.shareId}/list?path=${encodeURIComponent(nextPath)}`);
      setEntries(body.entries);
      setScreen('browse');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not open folder');
    } finally {
      setBusy('');
    }
  }

  useEffect(() => {
    void api('/api/session/me').then(() => loadShares()).catch(() => setScreen('pair'));
  }, []);

  useEffect(() => {
    if (token && screen === 'pair' && !pairStarted.current) {
      pairStarted.current = true;
      void pair();
    }
  }, [token]);

  useEffect(() => {
    if (screen === 'pair') return;
    const socket = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
    setWs(socket);
    socket.onmessage = (event) => {
      const message = JSON.parse(String(event.data)) as ServerWsMessage;
      if (message.type === 'session:revoked' || message.type === 'server:panic') {
        setScreen('pair');
        setStatus('Disconnected by the PC.');
      }
      if (message.type === 'shares:updated') void loadShares();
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
      if (message.type === 'notes:updated') void api<NoteRecord[]>('/api/notes').then(setNotes);
      if (message.type === 'transfer:progress') {
        const pct = message.progress.totalBytes ? Math.round((message.progress.bytesReceived / message.progress.totalBytes) * 100) : 0;
        setProgress(`${message.progress.fileName} ${pct}%`);
      }
      if (message.type === 'cast:state') {
        setCastActive(message.active);
        setCastWindow(message.windowName);
      }
      if (message.type === 'cast:signal') {
        setCastSignal(message.payload);
      }
    };
    return () => socket.close();
  }, [screen]);

  async function pair() {
    setError('');
    setStatus('Waiting for approval on the PC…');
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
    const body = await response.json() as { requestId: string; error?: { message: string } };
    if (!response.ok) {
      setError(body.error?.message ?? 'Pairing failed');
      return;
    }
    for (;;) {
      const poll = await fetch(`/api/pair/status/${body.requestId}?wait=1`, { credentials: 'include' });
      const state = await poll.json() as { status: string };
      if (state.status === 'approved') {
        setStatus('Approved. Opening shares…');
        await loadShares();
        return;
      }
      if (state.status === 'denied' || state.status === 'expired') {
        setStatus(`Pairing ${state.status}.`);
        return;
      }
      setStatus('Waiting for approval on the PC…');
    }
  }

  async function openPreview(entry: DirectoryEntry) {
    setPreview(entry);
    setPreviewText('');
    setScreen('preview');
    if (entry.mimeType?.startsWith('text/') || entry.mimeType?.includes('json')) {
      const response = await fetch(`/api/shares/${share!.shareId}/preview?path=${encodeURIComponent(entry.relativePath)}`, { credentials: 'include' });
      setPreviewText(await response.text());
    }
  }

  async function uploadFiles(files: FileList | null, conflictMode: 'keep-both' | 'overwrite' | 'skip') {
    if (!share || !files) return;
    setError('');
    try {
      for (const file of Array.from(files)) {
        setProgress(`Uploading ${file.name}`);
        await uploadFile({
          shareId: share.shareId,
          relativeDir: path,
          file,
          conflictMode,
          onProgress: (sent, total) => setProgress(`${file.name} ${Math.round((sent / total) * 100)}%`)
        });
      }
      setProgress('Upload complete');
      if (share.canList) await openShare(share, path);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Upload failed');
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
        <button className="mt-5 w-full rounded-xl bg-blue-600 py-3 font-semibold" onClick={() => void pair()}>Request access</button>
        {error && <p className="mt-3 text-red-300">{error}</p>}
      </main>
    );
  }

  return (
    <div className="mx-auto min-h-full max-w-3xl pb-24">
      <header className="sticky top-0 z-10 flex items-center justify-between bg-vault-950/95 px-4 py-3">
        <div>
          <div className="font-semibold">LanVault</div>
          <div className="text-xs text-slate-400">{share ? share.displayName : 'Shared folders'}</div>
        </div>
        <button className="text-sm text-slate-300" onClick={() => { setShare(null); setScreen('shares'); }}>Shares</button>
      </header>

      {busy && <div className="mx-4 mt-3 rounded-xl bg-vault-800 px-3 py-2 text-sm">{busy}</div>}
      {progress && <div className="mx-4 mt-3 rounded-xl bg-vault-800 px-3 py-2 text-sm">{progress}</div>}
      {error && <div className="mx-4 mt-3 rounded-xl bg-red-950 px-3 py-2 text-sm text-red-200">{error}</div>}

      {screen === 'shares' && (
        <div className="space-y-3 p-4">
          {shares.map((item) => (
            <button key={item.shareId} className="w-full rounded-2xl bg-vault-800 p-4 text-left" onClick={() => void openShare(item)}>
              <div className="font-semibold">{item.displayName}</div>
              <div className="text-xs text-slate-400">{item.permission}</div>
            </button>
          ))}
        </div>
      )}

      {screen === 'browse' && share && (
        <div className="p-4">
          <div className="mb-3 flex items-center justify-between text-sm text-slate-400">
            <button onClick={() => {
              const parent = path.split('/').slice(0, -1).join('/');
              void openShare(share, parent);
            }}>{path || '/'}</button>
            {share.canDownload && (
              <a className="text-blue-300" href={`/api/shares/${share.shareId}/zip?path=${encodeURIComponent(path)}`}>ZIP</a>
            )}
          </div>
          {share.canUpload && (
            <div className="mb-4 flex gap-2">
              <label className="flex-1 rounded-xl bg-blue-600 py-3 text-center text-sm">
                Upload
                <input hidden type="file" multiple onChange={(event) => void uploadFiles(event.target.files, 'keep-both')} />
              </label>
              {share.canDeleteRename && (
                <label className="flex-1 rounded-xl bg-vault-800 py-3 text-center text-sm">
                  Overwrite
                  <input hidden type="file" multiple onChange={(event) => void uploadFiles(event.target.files, 'overwrite')} />
                </label>
              )}
              {share.canList && (
                <label className="flex-1 rounded-xl bg-vault-800 py-3 text-center text-sm">
                  Skip existing
                  <input hidden type="file" multiple onChange={(event) => void uploadFiles(event.target.files, 'skip')} />
                </label>
              )}
            </div>
          )}
          {share.permission === 'drop-box' && <p className="text-slate-400">This folder is upload-only. Existing files stay hidden.</p>}
          <div className="space-y-2">
            {entries.map((entry) => (
              <div key={entry.relativePath} className="flex items-center justify-between rounded-2xl bg-vault-800 px-4 py-3">
                <button className="min-w-0 flex-1 text-left" onClick={() => entry.kind === 'directory' ? void openShare(share, entry.relativePath) : void openPreview(entry)}>
                  <div className="truncate">{entry.kind === 'directory' ? '📁' : entry.mimeType?.startsWith('image/') ? '🖼️' : '📄'} {entry.name}</div>
                  <div className="text-xs text-slate-400">{formatSize(entry.size)}</div>
                </button>
                {share.canDownload && entry.kind === 'file' && (
                  <a className="ml-3 text-sm text-blue-300" href={`/api/shares/${share.shareId}/download?path=${encodeURIComponent(entry.relativePath)}`}>Save</a>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {screen === 'preview' && share && preview && (
        <div className="p-4">
          <button className="mb-3 text-blue-300" onClick={() => setScreen('browse')}>Back</button>
          <h2 className="mb-3 font-semibold">{preview.name}</h2>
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
          {previewText && <pre className="overflow-auto rounded-xl bg-vault-800 p-3 text-xs">{previewText}</pre>}
        </div>
      )}

      {screen === 'clipboard' && (
        <div className="space-y-4 p-4">
          <textarea className="h-32 w-full rounded-xl bg-vault-800 p-3" value={clipDraft} onChange={(event) => setClipDraft(event.target.value)} />
          <div className="flex gap-2">
            <button className="rounded-xl bg-blue-600 px-4 py-2" onClick={() => api('/api/clipboard', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: clipDraft }) })}>Send to PC</button>
            <button className="rounded-xl bg-vault-800 px-4 py-2" onClick={() => void copyText(clipboard?.text ?? clipDraft).then((ok) => setProgress(ok ? 'Copied' : 'Select the text and copy it by hand'))}>Copy</button>
          </div>
          <textarea className="h-24 w-full rounded-xl bg-vault-800 p-3" value={noteDraft} onChange={(event) => setNoteDraft(event.target.value)} placeholder="Quick note" />
          <button className="rounded-xl bg-blue-600 px-4 py-2" onClick={() => api('/api/notes', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: noteDraft }) }).then(() => { setNoteDraft(''); return api<NoteRecord[]>('/api/notes').then(setNotes); })}>Save note</button>
          {notes.map((note) => <div key={note.id} className="rounded-xl bg-vault-800 p-3 text-sm">{note.text}</div>)}
        </div>
      )}

      <nav className="fixed bottom-0 left-0 right-0 grid grid-cols-3 border-t border-slate-800 bg-vault-950">
        <button className="py-3" onClick={() => { setShare(null); setScreen('shares'); }}>Files</button>
        <button className="py-3" onClick={() => {
          void api<ClipboardState>('/api/clipboard').then((state) => { setClipboard(state); setClipDraft(state.text); });
          void api<NoteRecord[]>('/api/notes').then(setNotes);
          setScreen('clipboard');
        }}>Clipboard</button>
        <button className="py-3" onClick={() => void fetch('/api/session/logout', { method: 'POST', credentials: 'include' }).then(() => setScreen('pair'))}>Disconnect</button>
      </nav>

      <MobileCastViewer
        active={castActive}
        windowName={castWindow}
        lastSignal={castSignal}
        send={(payload) => ws?.send(JSON.stringify({ type: 'cast:signal', payload }))}
        onStop={() => ws?.send(JSON.stringify({ type: 'cast:stop' }))}
      />
    </div>
  );
}
