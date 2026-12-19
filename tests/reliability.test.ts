import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AuditLog } from '../src/server/audit/audit-log.js';
import { desktopHeaders, makeTempDir, pairAndGetCookie, startTestServer, writeFile } from './helpers.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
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
    body: JSON.stringify({ folderPath: shareRoot, permission: 'read-only' })
  });
  const { shareId } = (await add.json()) as { shareId: string };
  const cookie = await pairAndGetCookie(baseUrl, runtime);
  return { runtime, baseUrl, shareRoot, shareId, cookie, dataDir };
}

describe('audit log', () => {
  it('logs one view per file, not one per range request', async () => {
    const ctx = await boot();
    writeFile(path.join(ctx.shareRoot, 'movie.mp4'), Buffer.alloc(10_000));
    const url = `${ctx.baseUrl}/api/shares/${ctx.shareId}/file?path=movie.mp4`;
    for (const range of ['bytes=0-', 'bytes=1000-1999', 'bytes=5000-']) {
      await (await fetch(url, { headers: { cookie: ctx.cookie, range } })).arrayBuffer();
    }
    const views = ctx.runtime.audit.query({ action: 'VIEW' }).filter((event) => event.target === 'movie.mp4');
    expect(views).toHaveLength(1);
  });

  it('appends JSON lines and moves an old log over', () => {
    const dir = makeTempDir('lanvault-audit-');
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.writeFileSync(
      path.join(dir, 'audit-log.json'),
      JSON.stringify([{ id: 'old', timestamp: 1, action: 'PAIR', deviceId: null, deviceName: 'x', remoteIp: null, shareId: null, target: null, detail: null }])
    );
    const log = new AuditLog(dir);
    expect(log.query().map((event) => event.id)).toEqual(['old']);
    log.record({ action: 'VIEW', deviceId: null, deviceName: 'p', remoteIp: null, shareId: null, target: 'a.txt', detail: null });
    log.flush();
    const lines = fs.readFileSync(path.join(dir, 'audit-log.jsonl'), 'utf8').trim().split('\n');
    expect(lines).toHaveLength(2);
    expect(fs.existsSync(path.join(dir, 'audit-log.json.bak'))).toBe(true);
    expect(new AuditLog(dir).query()).toHaveLength(2);
  });
});

describe('folder listing', () => {
  it('pages through large folders', async () => {
    const ctx = await boot();
    for (let i = 0; i < 12; i += 1) writeFile(path.join(ctx.shareRoot, `f${String(i).padStart(2, '0')}.txt`), 'x');
    const page = (await (
      await fetch(`${ctx.baseUrl}/api/shares/${ctx.shareId}/list?path=&offset=10&limit=5`, { headers: { cookie: ctx.cookie } })
    ).json()) as { entries: Array<{ name: string }>; total: number };
    expect(page.total).toBe(12);
    expect(page.entries.map((entry) => entry.name)).toEqual(['f10.txt', 'f11.txt']);
  });

  it('answers 400 when asked to list a file', async () => {
    const ctx = await boot();
    writeFile(path.join(ctx.shareRoot, 'a.txt'), 'x');
    const res = await fetch(`${ctx.baseUrl}/api/shares/${ctx.shareId}/list?path=a.txt`, { headers: { cookie: ctx.cookie } });
    expect(res.status).toBe(400);
  });
});

describe('zip downloads', () => {
  it('finishes when a folder links back to its parent', async () => {
    const ctx = await boot();
    writeFile(path.join(ctx.shareRoot, 'top', 'a.txt'), 'hello');
    fs.symlinkSync(ctx.shareRoot, path.join(ctx.shareRoot, 'top', 'loop'), process.platform === 'win32' ? 'junction' : 'dir');
    const res = await fetch(`${ctx.baseUrl}/api/shares/${ctx.shareId}/zip?path=`, { headers: { cookie: ctx.cookie } });
    const zip = Buffer.from(await res.arrayBuffer());
    expect(res.status).toBe(200);
    expect(zip.subarray(0, 2).toString()).toBe('PK');
    expect(zip.includes(Buffer.from('top/a.txt'))).toBe(true);
  }, 10_000);
});
