import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildFirewallPlan, encodePowerShell } from '../src/server/firewall.js';
import { classifyAdapter } from '../src/server/network/adapters.js';
import { ShareRegistry } from '../src/server/shares/share-registry.js';
import { readJsonFile, writeJsonAtomic } from '../src/server/store/persist.js';
import { desktopHeaders, makeTempDir, startTestServer } from './helpers.js';

const temps: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string) {
  const dir = makeTempDir(prefix);
  temps.push(dir);
  return dir;
}

describe('stored JSON', () => {
  it('keeps a copy of an unreadable file instead of losing it', () => {
    const dir = tempDir('lanvault-json-');
    const file = path.join(dir, 'shares.json');
    fs.writeFileSync(file, '{ not json');
    expect(readJsonFile(file, ['fallback'])).toEqual(['fallback']);
    expect(fs.readdirSync(dir).some((name) => name.startsWith('shares.json.corrupt-'))).toBe(true);
    writeJsonAtomic(file, [1, 2]);
    expect(readJsonFile(file, [])).toEqual([1, 2]);
  });
});

describe('shares on missing folders', () => {
  it('keeps the share and brings it back when the folder returns', () => {
    const dataDir = tempDir('lanvault-data-');
    const parent = tempDir('lanvault-drive-');
    const root = path.join(parent, 'usb');
    fs.mkdirSync(root);
    const first = new ShareRegistry(dataDir);
    const share = first.add({ folderPath: root, permission: 'read-only' });

    fs.renameSync(root, `${root}-unplugged`);
    const second = new ShareRegistry(dataDir);
    const offline = second.list().find((item) => item.shareId === share.shareId);
    expect(offline?.available).toBe(false);
    expect(() => second.get(share.shareId)).toThrow(/not available/);

    fs.renameSync(`${root}-unplugged`, root);
    expect(second.get(share.shareId).available).toBe(true);
  });

  it('hides unavailable shares from phones', async () => {
    const root = tempDir('lanvault-share-');
    const { runtime, baseUrl, dataDir } = await startTestServer();
    cleanups.push(async () => {
      await runtime.stop();
      fs.rmSync(dataDir, { recursive: true, force: true });
    });
    const share = runtime.shares.add({ folderPath: root, permission: 'read-only' });
    runtime.shares.list().find((item) => item.shareId === share.shareId)!.available = false;
    fs.rmSync(root, { recursive: true, force: true });
    const { pairAndGetCookie } = await import('./helpers.js');
    const cookie = await pairAndGetCookie(baseUrl, runtime);
    const list = (await (await fetch(`${baseUrl}/api/shares`, { headers: { cookie } })).json()) as unknown[];
    expect(list).toHaveLength(0);
  });
});

describe('adapter choice', () => {
  it.each([
    ['vEthernet (WSL)', 'virtual'],
    ['VirtualBox Host-Only Ethernet Adapter', 'virtual'],
    ['VMware Network Adapter VMnet8', 'virtual'],
    ['Tailscale', 'virtual'],
    ['Wi-Fi', 'wifi'],
    ['Ethernet 2', 'ethernet'],
    ['Local Area Connection* 10', 'hotspot']
  ])('classifies %s as %s', (name, kind) => {
    expect(classifyAdapter(name, '192.168.56.1', false)).toBe(kind);
  });
});

describe('firewall helper', () => {
  it('limits the rule to the local subnet and encodes scripts safely', () => {
    const plan = buildFirewallPlan(47821);
    expect(plan.createScript).toContain('-RemoteAddress LocalSubnet');
    expect(plan.createScript).toContain('-Profile Private');
    expect(Buffer.from(encodePowerShell(plan.createScript), 'base64').toString('utf16le')).toBe(plan.createScript);
    expect(() => buildFirewallPlan(70000)).toThrow();
  });
});

describe('console settings', () => {
  it('validates the idle timeout and reports changes', async () => {
    const { runtime, baseUrl, dataDir } = await startTestServer();
    cleanups.push(async () => {
      await runtime.stop();
      fs.rmSync(dataDir, { recursive: true, force: true });
    });
    const seen: unknown[] = [];
    runtime.events.on('settings', (value) => seen.push(value));
    const bad = await fetch(`${baseUrl}/api/desktop/settings`, {
      method: 'PATCH',
      headers: desktopHeaders(runtime),
      body: JSON.stringify({ idleTimeoutMs: 5 })
    });
    expect(bad.status).toBe(400);
    const good = await fetch(`${baseUrl}/api/desktop/settings`, {
      method: 'PATCH',
      headers: desktopHeaders(runtime),
      body: JSON.stringify({ idleTimeoutMs: 10 * 60_000, windowCastEnabled: true })
    });
    expect(good.ok).toBe(true);
    expect(seen).toEqual([expect.objectContaining({ idleTimeoutMs: 600_000, windowCastEnabled: true })]);
  });
});
