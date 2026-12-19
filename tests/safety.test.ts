import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readCookie } from '../src/server/websocket/hub.js';
import { desktopHeaders, makeTempDir, pairAndGetCookie, startTestServer, writeFile } from './helpers.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

async function bootShare(permission: 'read-only' | 'drop-box' | 'read-write', allowDeleteRename = false) {
  const shareRoot = makeTempDir('lanvault-share-');
  writeFile(path.join(shareRoot, 'keep.txt'), 'keep me');
  writeFile(path.join(shareRoot, 'sub', 'inner.txt'), 'inner');
  const { runtime, baseUrl, dataDir } = await startTestServer();
  cleanups.push(async () => {
    await runtime.stop();
    fs.rmSync(shareRoot, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const addRes = await fetch(`${baseUrl}/api/desktop/shares`, {
    method: 'POST',
    headers: desktopHeaders(runtime),
    body: JSON.stringify({ folderPath: shareRoot, permission, allowDeleteRename })
  });
  const share = (await addRes.json()) as { shareId: string };
  expect(addRes.ok).toBe(true);
  const cookie = await pairAndGetCookie(baseUrl, runtime);
  return { runtime, baseUrl, shareRoot, shareId: share.shareId, cookie };
}

async function initUpload(baseUrl: string, cookie: string, shareId: string, fileName: string, conflictMode: string, size = 4) {
  return fetch(`${baseUrl}/api/uploads/init`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ shareId, relativeDir: '', fileName, size, conflictMode })
  });
}

describe('share root protection', () => {
  it.each(['sub/..', './.', 'sub/../.', 'a%2F..', '.', '/'])('refuses to delete the root via %s', async (rootPath) => {
    const { baseUrl, shareId, cookie, shareRoot } = await bootShare('read-write', true);
    const res = await fetch(`${baseUrl}/api/shares/${shareId}/entry?path=${encodeURIComponent(rootPath)}`, {
      method: 'DELETE',
      headers: { cookie }
    });
    expect(res.status).toBe(400);
    expect(fs.existsSync(path.join(shareRoot, 'keep.txt'))).toBe(true);
  });

  it('still deletes a normal entry', async () => {
    const { baseUrl, shareId, cookie, shareRoot } = await bootShare('read-write', true);
    const res = await fetch(`${baseUrl}/api/shares/${shareId}/entry?path=sub`, { method: 'DELETE', headers: { cookie } });
    expect(res.ok).toBe(true);
    expect(fs.existsSync(path.join(shareRoot, 'sub'))).toBe(false);
  });

  it('refuses to rename the root', async () => {
    const { baseUrl, shareId, cookie } = await bootShare('read-write', true);
    const res = await fetch(`${baseUrl}/api/shares/${shareId}/rename`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ path: 'sub/..', newName: 'moved' })
    });
    expect(res.status).toBe(400);
  });
});

describe('websocket upgrade input', () => {
  it('parses cookies without throwing on bad encoding', () => {
    expect(readCookie('lanvault_session=%E0%A4%A', 'lanvault_session')).toBeUndefined();
    expect(readCookie('a=1; lanvault_session=abc%20d', 'lanvault_session')).toBe('abc d');
    expect(readCookie('other=1', 'lanvault_session')).toBeUndefined();
  });

  it('survives a malformed cookie on the upgrade request', async () => {
    const { runtime, baseUrl, dataDir } = await startTestServer();
    cleanups.push(async () => {
      await runtime.stop();
      fs.rmSync(dataDir, { recursive: true, force: true });
    });
    const status = await new Promise<number>((resolve) => {
      const req = http.request(`${baseUrl}/ws`, {
        headers: {
          Connection: 'Upgrade',
          Upgrade: 'websocket',
          'Sec-WebSocket-Version': '13',
          'Sec-WebSocket-Key': Buffer.from('0123456789abcdef').toString('base64'),
          Cookie: 'lanvault_session=%E0%A4%A'
        }
      });
      req.on('response', (res) => resolve(res.statusCode ?? 0));
      req.on('upgrade', () => resolve(101));
      req.on('error', () => resolve(-1));
      req.end();
    });
    expect(status).toBe(401);
    const health = await fetch(`${baseUrl}/api/health`);
    expect(health.ok).toBe(true);
  });
});

describe('active content in shares', () => {
  it.each(['page.html', 'logo.svg', 'app.js', 'feed.xml'])('serves %s as sandboxed plain text', async (name) => {
    const { baseUrl, shareId, cookie, shareRoot } = await bootShare('read-only');
    writeFile(path.join(shareRoot, name), '<script>alert(1)</script>');
    const res = await fetch(`${baseUrl}/api/shares/${shareId}/preview?path=${encodeURIComponent(name)}`, { headers: { cookie } });
    expect(res.ok).toBe(true);
    expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(res.headers.get('content-security-policy')).toContain('sandbox');
  });

  it('keeps PDFs previewable in a same-origin frame', async () => {
    const { baseUrl, shareId, cookie, shareRoot } = await bootShare('read-only');
    writeFile(path.join(shareRoot, 'doc.pdf'), '%PDF-1.4');
    const res = await fetch(`${baseUrl}/api/shares/${shareId}/preview?path=doc.pdf`, { headers: { cookie } });
    expect(res.headers.get('content-type')).toBe('application/pdf');
    expect(res.headers.get('x-frame-options')).toBe('SAMEORIGIN');
  });

  it('does not allow inline scripts in the app shell', async () => {
    const { baseUrl } = await bootShare('read-only');
    const res = await fetch(`${baseUrl}/api/health`);
    expect(res.headers.get('content-security-policy')).not.toContain("'unsafe-inline'; connect");
    expect(res.headers.get('content-security-policy')).toMatch(/script-src 'self';/);
  });
});

describe('conflict modes follow share permissions', () => {
  it('rejects overwrite on a drop-box', async () => {
    const { baseUrl, shareId, cookie } = await bootShare('drop-box');
    expect((await initUpload(baseUrl, cookie, shareId, 'keep.txt', 'overwrite')).status).toBe(403);
  });

  it('rejects skip on a drop-box', async () => {
    const { baseUrl, shareId, cookie } = await bootShare('drop-box');
    expect((await initUpload(baseUrl, cookie, shareId, 'keep.txt', 'skip')).status).toBe(403);
  });

  it('hides the renamed name on a drop-box', async () => {
    const { baseUrl, shareId, cookie } = await bootShare('drop-box');
    const res = await initUpload(baseUrl, cookie, shareId, 'keep.txt', 'keep-both');
    const body = (await res.json()) as { storedName: string };
    expect(res.ok).toBe(true);
    expect(body.storedName).toBe('keep.txt');
  });

  it('rejects overwrite on read-write without delete', async () => {
    const { baseUrl, shareId, cookie } = await bootShare('read-write', false);
    expect((await initUpload(baseUrl, cookie, shareId, 'keep.txt', 'overwrite')).status).toBe(403);
  });

  it('allows overwrite on read-write with delete', async () => {
    const { baseUrl, shareId, cookie, shareRoot } = await bootShare('read-write', true);
    const payload = Buffer.from('new!');
    const init = (await (await initUpload(baseUrl, cookie, shareId, 'keep.txt', 'overwrite', payload.length)).json()) as { uploadId: string };
    const put = await fetch(`${baseUrl}/api/uploads/${init.uploadId}/chunks/0`, {
      method: 'PUT',
      headers: { cookie, 'content-type': 'application/octet-stream', 'x-chunk-sha256': createHash('sha256').update(payload).digest('hex') },
      body: payload
    });
    expect(put.ok).toBe(true);
    const done = await fetch(`${baseUrl}/api/uploads/${init.uploadId}/complete`, { method: 'POST', headers: { cookie } });
    expect(done.ok).toBe(true);
    expect(fs.readFileSync(path.join(shareRoot, 'keep.txt'), 'utf8')).toBe('new!');
  });
});

describe('revoking access cuts transfers in progress', () => {
  const SIZE = 256 * 1024 * 1024;

  function startPausedDownload(baseUrl: string, shareId: string, cookie: string) {
    return new Promise<{ finish: () => Promise<number> }>((resolve, reject) => {
      const req = http.get(`${baseUrl}/api/shares/${shareId}/download?path=big.bin`, { headers: { cookie } }, (res) => {
        res.pause();
        let received = 0;
        const finish = () =>
          new Promise<number>((done) => {
            res.on('data', (chunk: Buffer) => {
              received += chunk.length;
            });
            res.on('end', () => done(received));
            res.on('error', () => done(received));
            res.on('close', () => done(received));
            res.resume();
          });
        setTimeout(() => resolve({ finish }), 100);
      });
      req.on('error', reject);
    });
  }

  it.each(['panic', 'disconnect'] as const)('stops a download on %s', async (action) => {
    const { runtime, baseUrl, shareId, cookie, shareRoot } = await bootShare('read-only');
    const fd = fs.openSync(path.join(shareRoot, 'big.bin'), 'w');
    fs.ftruncateSync(fd, SIZE);
    fs.closeSync(fd);
    const download = await startPausedDownload(baseUrl, shareId, cookie);
    if (action === 'panic') {
      await fetch(`${baseUrl}/api/desktop/panic`, { method: 'POST', headers: desktopHeaders(runtime) });
    } else {
      const deviceId = runtime.sessions.listDevices()[0]!.deviceId;
      await fetch(`${baseUrl}/api/desktop/devices/${deviceId}/disconnect`, { method: 'POST', headers: desktopHeaders(runtime), body: '{}' });
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await download.finish()).toBeLessThan(SIZE);
  });
});
