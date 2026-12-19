import fs from 'node:fs';
import path from 'node:path';

export function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
}

export function readJsonFile<T>(filePath: string, fallback: T): T {
  let raw: string;
  try {
    if (!fs.existsSync(filePath)) {
      return fallback;
    }
    raw = fs.readFileSync(filePath, 'utf8');
  } catch {
    return fallback;
  }
  try {
    return JSON.parse(raw) as T;
  } catch {
    // Keep the unreadable file so nothing is lost when the caller rewrites it.
    try {
      fs.copyFileSync(filePath, `${filePath}.corrupt-${Date.now()}`);
    } catch {
      // Best effort.
    }
    return fallback;
  }
}

const RETRYABLE = new Set(['EPERM', 'EBUSY', 'EACCES']);

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function writeJsonAtomic(filePath: string, value: unknown): void {
  ensureDir(path.dirname(filePath));
  const data = JSON.stringify(value, null, 2);
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tempPath, data, 'utf8');
  // Antivirus and indexers on Windows briefly lock files, which makes rename
  // fail with EPERM/EBUSY. Retry a few times before giving up on atomicity.
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      fs.renameSync(tempPath, filePath);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? '';
      if (!RETRYABLE.has(code)) {
        fs.rmSync(tempPath, { force: true });
        throw error;
      }
      sleepSync(20 * (attempt + 1));
    }
  }
  fs.writeFileSync(filePath, data, 'utf8');
  fs.rmSync(tempPath, { force: true });
}

export function defaultDataDir(): string {
  if (process.env.LANVAULT_DATA_DIR) {
    return path.resolve(process.env.LANVAULT_DATA_DIR);
  }
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA ?? path.join(process.env.USERPROFILE ?? '.', 'AppData', 'Roaming');
    return path.join(appData, 'LanVault');
  }
  return path.join(process.cwd(), '.lanvault-data');
}
