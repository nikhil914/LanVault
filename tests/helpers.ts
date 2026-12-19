import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLanVaultServer, type LanVaultRuntime } from '../src/server/app.js';

export function makeTempDir(prefix = 'lanvault-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function writeFile(filePath: string, contents: string | Buffer): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, contents);
}

export async function startTestServer(overrides?: {
  autoApproveLoopback?: boolean;
  dataDir?: string;
}): Promise<{ runtime: LanVaultRuntime; baseUrl: string; dataDir: string }> {
  const dataDir = overrides?.dataDir ?? makeTempDir('lanvault-data-');
  const runtime = await createLanVaultServer({
    dataDir,
    bindAddress: '127.0.0.1',
    port: 0,
    autoApproveLoopback: overrides?.autoApproveLoopback ?? true,
    logger: false
  });
  await runtime.start();
  return {
    runtime,
    baseUrl: `http://127.0.0.1:${runtime.settings.port}`,
    dataDir
  };
}

export async function pairAndGetCookie(baseUrl: string, runtime: LanVaultRuntime): Promise<string> {
  const secrets = runtime.sessions.getPairingSecrets();
  const requestRes = await fetch(`${baseUrl}/api/pair/request`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'user-agent': 'LanVaultTest/1.0' },
    body: JSON.stringify({ token: secrets.token, deviceName: 'Test Phone' })
  });
  const requestBody = (await requestRes.json()) as { requestId: string };
  if (!requestRes.ok) {
    throw new Error(`pair request failed: ${JSON.stringify(requestBody)}`);
  }

  const pending = runtime.sessions.getRequest(requestBody.requestId);
  if (pending.status === 'pending') {
    runtime.sessions.approve(requestBody.requestId);
  }

  const statusRes = await fetch(`${baseUrl}/api/pair/status/${requestBody.requestId}`);
  if (!statusRes.ok) {
    throw new Error(`pair status failed: ${statusRes.status}`);
  }
  const cookie = statusRes.headers.get('set-cookie');
  if (!cookie) {
    throw new Error('session cookie missing');
  }
  return cookie.split(';')[0] ?? cookie;
}

export function desktopHeaders(runtime: LanVaultRuntime): Record<string, string> {
  return {
    'content-type': 'application/json',
    'x-lanvault-desktop-token': runtime.desktopToken
  };
}
