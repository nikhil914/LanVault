import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PathSecurityError } from '../src/shared/errors.js';
import {
  canonicalizeShareRoot,
  safeResolvePath,
  sanitizeFileName
} from '../src/server/security/safe-resolve-path.js';
import { makeTempDir, writeFile } from './helpers.js';

const temps: string[] = [];

afterEach(() => {
  for (const dir of temps.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function setupShare(): { share: { shareId: string; canonicalRoot: string }; root: string; outside: string } {
  const root = makeTempDir('lanvault-share-');
  const outside = makeTempDir('lanvault-outside-');
  temps.push(root, outside);
  writeFile(path.join(root, 'docs', 'readme.txt'), 'hello');
  writeFile(path.join(outside, 'secret.txt'), 'top-secret');
  return {
    root,
    outside,
    share: { shareId: 'share-1', canonicalRoot: canonicalizeShareRoot(root) }
  };
}

describe('percent signs are literal', () => {
  it('resolves file names that contain percent sequences', () => {
    const { share, root } = setupShare();
    writeFile(path.join(root, '50% off.pdf'), 'x');
    writeFile(path.join(root, '100%25.txt'), 'x');
    expect(path.basename(safeResolvePath(share, '50% off.pdf'))).toBe('50% off.pdf');
    expect(path.basename(safeResolvePath(share, '100%25.txt'))).toBe('100%25.txt');
    expect(sanitizeFileName('50% off.pdf')).toBe('50% off.pdf');
  });
});

describe('safeResolvePath sandbox', () => {
  it('resolves a normal nested file inside the share', () => {
    const { share, root } = setupShare();
    const resolved = safeResolvePath(share, 'docs/readme.txt');
    expect(resolved.toLowerCase()).toBe(path.join(fs.realpathSync.native(root), 'docs', 'readme.txt').toLowerCase());
  });

  it('rejects parent-directory traversal', () => {
    const { share } = setupShare();
    expect(() => safeResolvePath(share, '../secret.txt')).toThrow(PathSecurityError);
    expect(() => safeResolvePath(share, 'docs/../../secret.txt')).toThrow(PathSecurityError);
  });

  it('never decodes encoded traversal into a real escape', () => {
    const { share, root } = setupShare();
    const inside = fs.realpathSync.native(root);
    for (const attempt of ['%2e%2e/%2e%2e/secret.txt', '%252e%252e/%252e%252e/secret.txt', '..%2f..%2fsecret.txt']) {
      expect(() => safeResolvePath(share, attempt)).toThrow();
      const created = safeResolvePath(share, attempt, { forCreate: true });
      expect(created.toLowerCase().startsWith(inside.toLowerCase())).toBe(true);
    }
  });

  it('rejects null bytes', () => {
    const { share } = setupShare();
    expect(() => safeResolvePath(share, 'docs/readme.txt\0.png')).toThrow(PathSecurityError);
    expect(() => safeResolvePath(share, 'docs/%00readme.txt')).toThrow();
  });

  it('rejects absolute paths, drive letters, and UNC paths', () => {
    const { share } = setupShare();
    expect(() => safeResolvePath(share, 'C:\\Windows\\System32\\drivers\\etc\\hosts')).toThrow(PathSecurityError);
    expect(() => safeResolvePath(share, 'C:/Windows/notepad.exe')).toThrow(PathSecurityError);
    expect(() => safeResolvePath(share, '/Windows/notepad.exe')).toThrow(PathSecurityError);
    expect(() => safeResolvePath(share, '\\\\localhost\\c$\\Windows')).toThrow(PathSecurityError);
    expect(() => safeResolvePath(share, '//localhost/c$/Windows')).toThrow(PathSecurityError);
  });

  it('rejects NTFS alternate data stream syntax', () => {
    const { share } = setupShare();
    expect(() => safeResolvePath(share, 'docs/readme.txt:hidden')).toThrow(PathSecurityError);
  });

  it('rejects Windows reserved device names', () => {
    const { share } = setupShare();
    expect(() => safeResolvePath(share, 'docs/CON')).toThrow(PathSecurityError);
    expect(() => safeResolvePath(share, 'NUL.txt', { forCreate: true })).toThrow(PathSecurityError);
  });

  it('blocks directory junctions that point outside the share', () => {
    const { share, root, outside } = setupShare();
    const junction = path.join(root, 'escape');
    if (process.platform === 'win32') {
      fs.symlinkSync(outside, junction, 'junction');
    } else {
      fs.symlinkSync(outside, junction, 'dir');
    }
    expect(() => safeResolvePath(share, 'escape/secret.txt')).toThrow(PathSecurityError);
    expect(() => safeResolvePath(share, 'escape')).toThrow(PathSecurityError);
  });

  it('blocks file symlinks that point outside the share', () => {
    const { share, root, outside } = setupShare();
    const link = path.join(root, 'leak.txt');
    try {
      fs.symlinkSync(path.join(outside, 'secret.txt'), link, 'file');
    } catch {
      // Creating file symlinks on Windows may require Developer Mode or elevation.
      // Junction coverage above still proves reparse-point escape is blocked.
      return;
    }
    expect(() => safeResolvePath(share, 'leak.txt')).toThrow(PathSecurityError);
  });

  it('allows creating a new file under an existing in-share directory', () => {
    const { share, root } = setupShare();
    const resolved = safeResolvePath(share, 'docs/new-upload.bin', { forCreate: true });
    expect(resolved.toLowerCase().startsWith(fs.realpathSync.native(root).toLowerCase())).toBe(true);
    expect(path.basename(resolved)).toBe('new-upload.bin');
  });

  it('rejects create paths whose existing ancestor is a junction outside the share', () => {
    const { share, root, outside } = setupShare();
    const junction = path.join(root, 'escape');
    if (process.platform === 'win32') {
      fs.symlinkSync(outside, junction, 'junction');
    } else {
      fs.symlinkSync(outside, junction, 'dir');
    }
    expect(() => safeResolvePath(share, 'escape/new.bin', { forCreate: true })).toThrow(PathSecurityError);
  });
});

describe('canonicalizeShareRoot', () => {
  it('stores a realpath and rejects missing roots', () => {
    const root = makeTempDir('lanvault-canon-');
    temps.push(root);
    expect(canonicalizeShareRoot(root)).toBe(fs.realpathSync.native(root));
    expect(() => canonicalizeShareRoot(path.join(os.tmpdir(), 'lanvault-missing-root-xyz'))).toThrow(PathSecurityError);
  });
});
