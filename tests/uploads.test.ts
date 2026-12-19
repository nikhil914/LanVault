import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { STALE_UPLOAD_MS } from '../src/server/transfer/chunked-upload.js';
import { DEFAULT_CHUNK_SIZE_BYTES } from '../src/shared/constants.js';
import { desktopHeaders, makeTempDir, pairAndGetCookie, startTestServer } from './helpers.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

async function boot() {
  const shareRoot = makeTempDir('lanvault-share-');
  const { runtime, baseUrl, dataDir } = await startTestServer();
  cleanups.push(async () => {
    await runtime.stop();
    fs.rmSync(shareRoot, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const add = await fetch(`${baseUrl}/api/desktop/shares`, {
    method: 'POST',
    headers: desktopHeaders(runtime),
    body: JSON.stringify({ folderPath: shareRoot, permission: 'read-write', allowDeleteRename: true })
  });
  const { shareId } = (await add.json()) as { shareId: string };
  const cookie = await pairAndGetCookie(baseUrl, runtime);
  return { runtime, baseUrl, shareRoot, shareId, cookie, dataDir };
}

async function init(ctx: Awaited<ReturnType<typeof boot>>, fileName: string, size: number) {
  const res = await fetch(`${ctx.baseUrl}/api/uploads/init`, {
    method: 'POST',
    headers: { cookie: ctx.cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ shareId: ctx.shareId, relativeDir: '', fileName, size, conflictMode: 'keep-both' })
  });
  expect(res.ok).toBe(true);
  return (await res.json()) as { uploadId: string; chunkSize: number; totalChunks: number };
}

async function sendAll(ctx: Awaited<ReturnType<typeof boot>>, uploadId: string, payload: Buffer, chunkSize: number) {
  const total = Math.max(1, Math.ceil(payload.length / chunkSize));
  await Promise.all(
    Array.from({ length: total }, async (_, index) => {
      const chunk = payload.subarray(index * chunkSize, Math.min((index + 1) * chunkSize, payload.length));
      const res = await fetch(`${ctx.baseUrl}/api/uploads/${uploadId}/chunks/${index}`, {
        method: 'PUT',
        headers: {
          cookie: ctx.cookie,
          'content-type': 'application/octet-stream',
          'x-chunk-sha256': createHash('sha256').update(chunk).digest('hex')
        },
        body: chunk
      });
      expect(res.ok).toBe(true);
    })
  );
}

const partials = (dir: string) => fs.readdirSync(dir).filter((name) => name.startsWith('.lanvault-partial-'));

describe('uploads', () => {
  it('writes chunks in parallel into one file and leaves nothing behind', async () => {
    const ctx = await boot();
    const payload = Buffer.alloc(DEFAULT_CHUNK_SIZE_BYTES * 3 + 99);
    for (let i = 0; i < payload.length; i += 4096) payload[i] = i % 251;
    const up = await init(ctx, 'video.bin', payload.length);
    expect(partials(ctx.shareRoot)).toHaveLength(1);
    await sendAll(ctx, up.uploadId, payload, up.chunkSize);
    const done = await fetch(`${ctx.baseUrl}/api/uploads/${up.uploadId}/complete`, { method: 'POST', headers: { cookie: ctx.cookie } });
    expect(done.ok).toBe(true);
    expect(fs.readFileSync(path.join(ctx.shareRoot, 'video.bin')).equals(payload)).toBe(true);
    expect(partials(ctx.shareRoot)).toHaveLength(0);
    expect(fs.readdirSync(path.join(ctx.dataDir, 'uploads'))).toHaveLength(0);
  });

  it('handles file names with percent signs', async () => {
    const ctx = await boot();
    const payload = Buffer.from('half price');
    const up = await init(ctx, '50% off.txt', payload.length);
    await sendAll(ctx, up.uploadId, payload, up.chunkSize);
    await fetch(`${ctx.baseUrl}/api/uploads/${up.uploadId}/complete`, { method: 'POST', headers: { cookie: ctx.cookie } });
    const file = await fetch(`${ctx.baseUrl}/api/shares/${ctx.shareId}/download?path=${encodeURIComponent('50% off.txt')}`, {
      headers: { cookie: ctx.cookie }
    });
    expect(file.ok).toBe(true);
    expect(await file.text()).toBe('half price');
  });

  it('lets two complete calls finish the same upload once', async () => {
    const ctx = await boot();
    const payload = Buffer.from('double tap');
    const up = await init(ctx, 'tap.txt', payload.length);
    await sendAll(ctx, up.uploadId, payload, up.chunkSize);
    const [a, b] = await Promise.all([
      fetch(`${ctx.baseUrl}/api/uploads/${up.uploadId}/complete`, { method: 'POST', headers: { cookie: ctx.cookie } }),
      fetch(`${ctx.baseUrl}/api/uploads/${up.uploadId}/complete`, { method: 'POST', headers: { cookie: ctx.cookie } })
    ]);
    expect([a.status, b.status].filter((status) => status === 200).length).toBeGreaterThanOrEqual(1);
    expect(fs.readdirSync(ctx.shareRoot).filter((name) => name.startsWith('tap'))).toEqual(['tap.txt']);
  });

  it('removes the partial file on abort', async () => {
    const ctx = await boot();
    const up = await init(ctx, 'gone.bin', 10);
    const res = await fetch(`${ctx.baseUrl}/api/uploads/${up.uploadId}`, { method: 'DELETE', headers: { cookie: ctx.cookie } });
    expect(res.ok).toBe(true);
    expect(partials(ctx.shareRoot)).toHaveLength(0);
  });

  it('sweeps uploads left idle for a day', async () => {
    const ctx = await boot();
    await init(ctx, 'stale.bin', 10);
    await ctx.runtime.uploads.sweepStale(Date.now() + STALE_UPLOAD_MS + 1000);
    expect(partials(ctx.shareRoot)).toHaveLength(0);
    expect(fs.readdirSync(path.join(ctx.dataDir, 'uploads'))).toHaveLength(0);
  });

  it('drops uploads when the device is disconnected', async () => {
    const ctx = await boot();
    await init(ctx, 'cut.bin', 10);
    const deviceId = ctx.runtime.sessions.listDevices()[0]!.deviceId;
    await fetch(`${ctx.baseUrl}/api/desktop/devices/${deviceId}/disconnect`, { method: 'POST', headers: desktopHeaders(ctx.runtime), body: '{}' });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(partials(ctx.shareRoot)).toHaveLength(0);
  });
});
