import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { afterEach, describe, expect, it } from 'vitest';
import { createLanVaultServer } from '../src/server/app.js';
import { createNetworkPolicy } from '../src/server/network/policy.js';
import { isInIpv4Subnet } from '../src/server/network/private-ip.js';
import { SessionManager } from '../src/server/security/sessions.js';
import { PIN_ATTEMPTS_PER_IP, PIN_FAILURES_BEFORE_ROTATE } from '../src/shared/constants.js';
import { makeTempDir, startTestServer } from './helpers.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

function rawStatus(url: string, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { headers }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('upgrade', () => resolve(101));
    req.on('error', reject);
    req.end();
  });
}

describe('network policy', () => {
  it('limits remotes to the bound subnet', () => {
    expect(isInIpv4Subnet('192.168.1.40', '192.168.1.10', '255.255.255.0')).toBe(true);
    expect(isInIpv4Subnet('192.168.2.40', '192.168.1.10', '255.255.255.0')).toBe(false);
    expect(isInIpv4Subnet('::ffff:10.0.0.7', '10.0.0.1', '255.255.255.0')).toBe(true);
    const loopOnly = createNetworkPolicy('127.0.0.1');
    expect(loopOnly.isAllowedRemote('127.0.0.1')).toBe(true);
    expect(loopOnly.isAllowedRemote('192.168.1.5')).toBe(false);
    expect(loopOnly.isAllowedRemote('8.8.8.8')).toBe(false);
  });

  it('accepts only host names that point at this server', () => {
    const policy = createNetworkPolicy('127.0.0.1');
    expect(policy.isAllowedHost('127.0.0.1:47821')).toBe(true);
    expect(policy.isAllowedHost('localhost')).toBe(true);
    expect(policy.isAllowedHost('[::1]:47821')).toBe(true);
    expect(policy.isAllowedHost('rebind.example:47821')).toBe(false);
    expect(policy.isAllowedHost(undefined)).toBe(false);
    expect(policy.isAllowedOrigin(undefined)).toBe(true);
    expect(policy.isAllowedOrigin('http://127.0.0.1:5173')).toBe(true);
    expect(policy.isAllowedOrigin('https://evil.example')).toBe(false);
    expect(policy.isAllowedOrigin('null')).toBe(false);
  });

  it('rejects requests and sockets that name another host or origin', async () => {
    const { runtime, baseUrl, dataDir } = await startTestServer();
    cleanups.push(async () => {
      await runtime.stop();
      fs.rmSync(dataDir, { recursive: true, force: true });
    });
    expect(await rawStatus(`${baseUrl}/api/health`, { Host: 'rebind.example' })).toBe(421);
    const ws = {
      Connection: 'Upgrade',
      Upgrade: 'websocket',
      'Sec-WebSocket-Version': '13',
      'Sec-WebSocket-Key': Buffer.from('0123456789abcdef').toString('base64')
    };
    expect(await rawStatus(`${baseUrl}/ws`, { ...ws, Origin: 'https://evil.example' })).toBe(403);
    expect(await rawStatus(`${baseUrl}/api/health`, {})).toBe(200);
  });
});

describe('session and pairing limits', () => {
  function approved(manager: SessionManager, ip: string) {
    const request = manager.createPairingRequest({ token: manager.getPairingSecrets().token, deviceName: 'p', userAgent: 'ua', remoteIp: ip });
    manager.approve(request.requestId);
    return manager.consumeApprovedSession(request.requestId, ip);
  }

  it('refuses a session cookie used from another address', () => {
    const manager = new SessionManager();
    const { session, token } = approved(manager, '192.168.1.20');
    expect(manager.touch(token, '192.168.1.20').deviceId).toBe(session.deviceId);
    expect(() => manager.touch(token, '192.168.1.99')).toThrow(/approved/);
  });

  it('keeps approved devices across a restart without storing cookies', () => {
    const dir = makeTempDir('lanvault-sessions-');
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const store = `${dir}/sessions.json`;
    const first = new SessionManager(60_000, store);
    const { session, token } = approved(first, '192.168.1.20');
    expect(fs.readFileSync(store, 'utf8')).not.toContain(token);
    const second = new SessionManager(60_000, store);
    expect(second.touch(token, '192.168.1.20').deviceId).toBe(session.deviceId);
    second.panic();
    expect(() => new SessionManager(60_000, store).getSession(token)).toThrow();
  });

  it('locks only the device that keeps guessing the PIN', () => {
    const manager = new SessionManager();
    const tryPin = (ip: string, pin: string) =>
      manager.createPairingRequest({ pin, deviceName: 'p', userAgent: 'ua', remoteIp: ip });
    for (let i = 0; i < PIN_ATTEMPTS_PER_IP; i += 1) {
      expect(() => tryPin('192.168.1.66', 'x')).toThrow();
    }
    expect(() => tryPin('192.168.1.66', manager.getPairingSecrets().pin)).toThrow(/Too many wrong attempts/);
    expect(tryPin('192.168.1.20', manager.getPairingSecrets().pin).status).toBe('pending');
  });

  it('changes the PIN after too many misses overall', () => {
    const manager = new SessionManager();
    const before = manager.getPairingSecrets().token;
    for (let i = 0; i < PIN_FAILURES_BEFORE_ROTATE; i += 1) {
      expect(() =>
        manager.createPairingRequest({ pin: 'x', deviceName: 'p', userAgent: 'ua', remoteIp: `10.0.0.${i + 1}` })
      ).toThrow();
    }
    expect(manager.getPairingSecrets().token).not.toBe(before);
  });

  it('caps waiting pairing requests per device', () => {
    const manager = new SessionManager();
    const token = manager.getPairingSecrets().token;
    const request = () => manager.createPairingRequest({ token, deviceName: 'p', userAgent: 'ua', remoteIp: '192.168.1.5' });
    request();
    request();
    request();
    expect(request).toThrow(/Too many pairing requests/);
  });
});

describe('certificate page', () => {
  it('serves the public certificate when HTTPS is on', async () => {
    const dataDir = makeTempDir('lanvault-data-');
    const runtime = await createLanVaultServer({ dataDir, bindAddress: '127.0.0.1', port: 0, tlsEnabled: true, logger: false });
    await runtime.start();
    cleanups.push(async () => {
      await runtime.stop();
      fs.rmSync(dataDir, { recursive: true, force: true });
    });
    const body = await new Promise<string>((resolve, reject) => {
      https
        .get(`https://127.0.0.1:${runtime.settings.port}/api/cert`, { rejectUnauthorized: false }, (res) => {
          let text = '';
          res.on('data', (chunk) => (text += chunk));
          res.on('end', () => resolve(text));
        })
        .on('error', reject);
    });
    expect(body).toContain('BEGIN CERTIFICATE');
    expect(body).not.toContain('PRIVATE KEY');
  });
});
