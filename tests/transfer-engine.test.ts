import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_CHUNK_SIZE_BYTES } from '../src/shared/constants.js';
import { desktopHeaders, makeTempDir, pairAndGetCookie, startTestServer, writeFile } from './helpers.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    await fn?.();
  }
});

async function bootShare(permission: 'read-only' | 'drop-box' | 'read-write' = 'read-write') {
  const shareRoot = makeTempDir('lanvault-share-');
  writeFile(path.join(shareRoot, 'hello.txt'), 'hello lanvault');
  writeFile(path.join(shareRoot, 'media', 'clip.bin'), Buffer.alloc(64 * 1024, 7));
  const { runtime, baseUrl, dataDir } = await startTestServer();
  cleanups.push(async () => {
    await runtime.stop();
    fs.rmSync(shareRoot, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const addRes = await fetch(`${baseUrl}/api/desktop/shares`, {
    method: 'POST',
    headers: desktopHeaders(runtime),
    body: JSON.stringify({
      folderPath: shareRoot,
      displayName: 'Test Share',
      permission,
      allowDeleteRename: permission === 'read-write'
    })
  });
  const share = (await addRes.json()) as { shareId: string };
  expect(addRes.ok).toBe(true);
  const cookie = await pairAndGetCookie(baseUrl, runtime);
  return { runtime, baseUrl, shareRoot, shareId: share.shareId, cookie };
}

describe('pairing and session cookies', () => {
  it('requires desktop approval unless auto-approve loopback is enabled', async () => {
    const { runtime, baseUrl, dataDir } = await startTestServer({ autoApproveLoopback: false });
    cleanups.push(async () => {
      await runtime.stop();
      fs.rmSync(dataDir, { recursive: true, force: true });
    });

    const secrets = runtime.sessions.getPairingSecrets();
    const requestRes = await fetch(`${baseUrl}/api/pair/request`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pin: secrets.pin, deviceName: 'Pixel' })
    });
    const pending = (await requestRes.json()) as { requestId: string };
    expect(requestRes.ok).toBe(true);

    const statusBefore = await fetch(`${baseUrl}/api/pair/status/${pending.requestId}`);
    const beforeBody = (await statusBefore.json()) as { status: string };
    expect(beforeBody.status).toBe('pending');
    expect(statusBefore.headers.get('set-cookie')).toBeNull();

    const approve = await fetch(`${baseUrl}/api/desktop/pair/approve`, {
      method: 'POST',
      headers: desktopHeaders(runtime),
      body: JSON.stringify({ requestId: pending.requestId })
    });
    expect(approve.ok).toBe(true);

    const statusAfter = await fetch(`${baseUrl}/api/pair/status/${pending.requestId}`);
    const cookie = statusAfter.headers.get('set-cookie') ?? '';
    expect(cookie).toContain('lanvault_session=');
    expect(cookie.toLowerCase()).toContain('httponly');
    expect(cookie.toLowerCase()).toContain('samesite=strict');
  });

  it('rejects unauthenticated share listing', async () => {
    const { baseUrl } = await bootShare();
    const res = await fetch(`${baseUrl}/api/shares`);
    expect(res.status).toBe(401);
  });
});

describe('share sandbox over HTTP', () => {
  it('never exposes Windows paths and blocks traversal', async () => {
    const { baseUrl, shareId, cookie, shareRoot } = await bootShare('read-only');
    const list = await fetch(`${baseUrl}/api/shares/${shareId}/list?path=`, {
      headers: { cookie }
    });
    const body = (await list.json()) as { entries: Array<{ name: string }>; share: Record<string, unknown> };
    expect(list.ok).toBe(true);
    expect(JSON.stringify(body)).not.toContain(shareRoot);
    expect(body.share).not.toHaveProperty('canonicalRoot');
    expect(body.entries.some((entry) => entry.name === 'hello.txt')).toBe(true);

    const traversal = await fetch(
      `${baseUrl}/api/shares/${shareId}/download?path=${encodeURIComponent('../hello.txt')}`,
      { headers: { cookie } }
    );
    expect(traversal.status).toBe(400);
  });

  it('enforces drop-box listing denial', async () => {
    const { baseUrl, shareId, cookie } = await bootShare('drop-box');
    const list = await fetch(`${baseUrl}/api/shares/${shareId}/list?path=`, {
      headers: { cookie }
    });
    expect(list.status).toBe(403);
  });
});

describe('range downloads and streaming zip', () => {
  it('serves full files and 206 partial content', async () => {
    const { baseUrl, shareId, cookie } = await bootShare('read-only');
    const full = await fetch(`${baseUrl}/api/shares/${shareId}/file?path=${encodeURIComponent('media/clip.bin')}`, {
      headers: { cookie }
    });
    expect(full.status).toBe(200);
    expect(full.headers.get('accept-ranges')).toBe('bytes');
    const fullBuf = Buffer.from(await full.arrayBuffer());
    expect(fullBuf.length).toBe(64 * 1024);

    const partial = await fetch(`${baseUrl}/api/shares/${shareId}/file?path=${encodeURIComponent('media/clip.bin')}`, {
      headers: { cookie, range: 'bytes=0-1023' }
    });
    expect(partial.status).toBe(206);
    expect(partial.headers.get('content-range')).toBe('bytes 0-1023/65536');
    const partBuf = Buffer.from(await partial.arrayBuffer());
    expect(partBuf.length).toBe(1024);
    expect(partBuf.equals(fullBuf.subarray(0, 1024))).toBe(true);
  });

  it('streams a folder zip without writing a temp archive', async () => {
    const { baseUrl, shareId, cookie, shareRoot } = await bootShare('read-only');
    const res = await fetch(`${baseUrl}/api/shares/${shareId}/zip?path=`, {
      headers: { cookie }
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/zip');
    const zip = Buffer.from(await res.arrayBuffer());
    expect(zip.subarray(0, 2).toString()).toBe('PK');
    const leftovers = fs.readdirSync(shareRoot).filter((name) => name.endsWith('.zip'));
    expect(leftovers).toEqual([]);
  });
});

describe('chunked uploads', () => {
  it('uploads a multi-chunk file with SHA-256 verification and resume metadata', async () => {
    const { baseUrl, shareId, cookie, shareRoot } = await bootShare('read-write');
    const payload = Buffer.alloc(DEFAULT_CHUNK_SIZE_BYTES + 1234, 9);
    const fileHash = createHash('sha256').update(payload).digest('hex');

    const initRes = await fetch(`${baseUrl}/api/uploads/init`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        shareId,
        relativeDir: '',
        fileName: 'big.bin',
        size: payload.length,
        sha256: fileHash,
        conflictMode: 'keep-both'
      })
    });
    const init = (await initRes.json()) as {
      uploadId: string;
      chunkSize: number;
      totalChunks: number;
    };
    expect(initRes.ok).toBe(true);
    expect(init.totalChunks).toBe(2);

    for (let index = 0; index < init.totalChunks; index += 1) {
      const start = index * init.chunkSize;
      const chunk = payload.subarray(start, Math.min(start + init.chunkSize, payload.length));
      const digest = createHash('sha256').update(chunk).digest('hex');
      const put = await fetch(`${baseUrl}/api/uploads/${init.uploadId}/chunks/${index}`, {
        method: 'PUT',
        headers: {
          cookie,
          'content-type': 'application/octet-stream',
          'x-chunk-sha256': digest
        },
        body: chunk
      });
      expect(put.ok).toBe(true);
    }

    const status = await fetch(`${baseUrl}/api/uploads/${init.uploadId}`, { headers: { cookie } });
    const statusBody = (await status.json()) as { receivedChunks: number[] };
    expect(statusBody.receivedChunks).toEqual([0, 1]);

    const complete = await fetch(`${baseUrl}/api/uploads/${init.uploadId}/complete`, {
      method: 'POST',
      headers: { cookie }
    });
    expect(complete.ok).toBe(true);
    const written = fs.readFileSync(path.join(shareRoot, 'big.bin'));
    expect(written.equals(payload)).toBe(true);
  });

  it('rejects a chunk with a bad checksum', async () => {
    const { baseUrl, shareId, cookie } = await bootShare('read-write');
    const payload = Buffer.from('checksum-test');
    const initRes = await fetch(`${baseUrl}/api/uploads/init`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        shareId,
        relativeDir: '',
        fileName: 'tiny.txt',
        size: payload.length,
        conflictMode: 'overwrite'
      })
    });
    const init = (await initRes.json()) as { uploadId: string };
    const put = await fetch(`${baseUrl}/api/uploads/${init.uploadId}/chunks/0`, {
      method: 'PUT',
      headers: {
        cookie,
        'content-type': 'application/octet-stream',
        'x-chunk-sha256': '0'.repeat(64)
      },
      body: payload
    });
    expect(put.status).toBe(400);
  });
});

describe('desktop isolation and panic switch', () => {
  it('rejects desktop APIs without the desktop token', async () => {
    const { baseUrl } = await bootShare();
    const res = await fetch(`${baseUrl}/api/desktop/state`);
    expect(res.status).toBe(403);
  });

  it('invalidates sessions after panic', async () => {
    const { runtime, baseUrl, shareId, cookie } = await bootShare();
    const panic = await fetch(`${baseUrl}/api/desktop/panic`, {
      method: 'POST',
      headers: desktopHeaders(runtime)
    });
    expect(panic.ok).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 50));
    await expect(
      fetch(`${baseUrl}/api/shares/${shareId}/list?path=`, { headers: { cookie } })
    ).rejects.toThrow();
  });
});
