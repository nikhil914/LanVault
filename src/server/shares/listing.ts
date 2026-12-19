import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { LanVaultError } from '../../shared/errors.js';
import type { DirectoryEntry, ShareRecord } from '../../shared/types.js';
import { mimeFromName, isPreviewable } from '../media/mime.js';
import { isPathInsideRoot, safeResolvePath, toPosixRelative } from '../security/safe-resolve-path.js';

async function mapPool<T, R>(items: T[], concurrency: number, mapper: (item: T) => Promise<R | null>): Promise<R[]> {
  const results: R[] = [];
  let index = 0;
  async function worker(): Promise<void> {
    while (index < items.length) {
      const current = index;
      index += 1;
      const mapped = await mapper(items[current]!);
      if (mapped) results.push(mapped);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
  return results;
}

export async function listShareDirectory(share: ShareRecord, relativePath: string): Promise<DirectoryEntry[]> {
  const absolute = safeResolvePath(share, relativePath, { mustExist: true });
  const stat = await fsp.stat(absolute);
  if (!stat.isDirectory()) {
    throw new LanVaultError('Path is not a folder.', 400, 'NOT_A_DIRECTORY');
  }

  const names = (await fsp.readdir(absolute)).filter((name) => name !== '.' && name !== '..' && !name.startsWith('.lanvault-'));
  const entries = await mapPool(names, 16, async (name) => {
    const childAbs = path.join(absolute, name);
    let realChild: string;
    try {
      realChild = await fsp.realpath(childAbs);
    } catch {
      return null;
    }
    if (!isPathInsideRoot(share.canonicalRoot, realChild)) {
      return null;
    }

    let childStat: fs.Stats;
    try {
      childStat = await fsp.stat(realChild);
    } catch {
      return null;
    }

    const relative = toPosixRelative(share.canonicalRoot, realChild);
    if (childStat.isDirectory()) {
      return {
        name,
        relativePath: relative,
        kind: 'directory' as const,
        size: null,
        mtimeMs: childStat.mtimeMs,
        mimeType: null,
        previewable: false
      };
    }
    if (childStat.isFile()) {
      return {
        name,
        relativePath: relative,
        kind: 'file' as const,
        size: childStat.size,
        mtimeMs: childStat.mtimeMs,
        mimeType: mimeFromName(name),
        previewable: isPreviewable(name)
      };
    }
    return null;
  });

  entries.sort((a, b) => {
    if (a.kind !== b.kind) {
      return a.kind === 'directory' ? -1 : 1;
    }
    return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
  });

  return entries;
}
