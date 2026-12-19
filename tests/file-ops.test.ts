import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { desktopHeaders, makeTempDir, pairAndGetCookie, startTestServer, writeFile } from './helpers.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

async function boot(permission: 'drop-box' | 'read-write') {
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
    body: JSON.stringify({ folderPath: shareRoot, permission, allowDeleteRename: permission === 'read-write' })
  });
  const { shareId } = (await add.json()) as { shareId: string };
  const cookie = await pairAndGetCookie(baseUrl, runtime);
  const post = (route: string, body: unknown) =>
    fetch(`${baseUrl}/api/shares/${shareId}/${route}`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify(body)
    });
  return { baseUrl, shareRoot, shareId, cookie, post };
}

describe('phone file actions', () => {
  it('creates nested folders for a folder upload and reports existing ones', async () => {
    const ctx = await boot('drop-box');
    expect((await ctx.post('mkdir', { path: '', name: 'Trip' })).ok).toBe(true);
    expect((await ctx.post('mkdir', { path: 'Trip', name: 'Day 1' })).ok).toBe(true);
    expect((await ctx.post('mkdir', { path: '', name: 'Trip' })).status).toBe(409);
    expect(fs.statSync(path.join(ctx.shareRoot, 'Trip', 'Day 1')).isDirectory()).toBe(true);
  });

  it('renames and deletes entries on a read-write share', async () => {
    const ctx = await boot('read-write');
    writeFile(path.join(ctx.shareRoot, 'old.txt'), 'x');
    expect((await ctx.post('rename', { path: 'old.txt', newName: 'new.txt' })).ok).toBe(true);
    expect(fs.existsSync(path.join(ctx.shareRoot, 'new.txt'))).toBe(true);
    const del = await fetch(`${ctx.baseUrl}/api/shares/${ctx.shareId}/entry?path=new.txt`, { method: 'DELETE', headers: { cookie: ctx.cookie } });
    expect(del.ok).toBe(true);
    expect(fs.existsSync(path.join(ctx.shareRoot, 'new.txt'))).toBe(false);
  });

  it('refuses rename and delete on a drop-box', async () => {
    const ctx = await boot('drop-box');
    writeFile(path.join(ctx.shareRoot, 'a.txt'), 'x');
    expect((await ctx.post('rename', { path: 'a.txt', newName: 'b.txt' })).status).toBe(403);
    const del = await fetch(`${ctx.baseUrl}/api/shares/${ctx.shareId}/entry?path=a.txt`, { method: 'DELETE', headers: { cookie: ctx.cookie } });
    expect(del.status).toBe(403);
  });
});
