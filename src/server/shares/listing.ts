import fs from 'node:fs';
import path from 'node:path';
import type { DirectoryEntry, ShareRecord } from '../../shared/types.js';
import { mimeFromName, isPreviewable } from '../media/mime.js';
import { isPathInsideRoot, safeResolvePath, toPosixRelative } from '../security/safe-resolve-path.js';

export function listShareDirectory(share: ShareRecord, relativePath: string): DirectoryEntry[] {
  const absolute = safeResolvePath(share, relativePath, { mustExist: true });
  const stat = fs.statSync(absolute);
  if (!stat.isDirectory()) {
    throw new Error('Path is not a directory.');
  }

  const names = fs.readdirSync(absolute);
  const entries: DirectoryEntry[] = [];

  for (const name of names) {
    if (name === '.' || name === '..') continue;
    if (name.startsWith('.lanvault-')) continue;

    const childAbs = path.join(absolute, name);
    let realChild: string;
    try {
      realChild = fs.realpathSync.native(childAbs);
    } catch {
      continue;
    }
    if (!isPathInsideRoot(share.canonicalRoot, realChild)) {
      continue;
    }

    let childStat: fs.Stats;
    try {
      childStat = fs.statSync(realChild);
    } catch {
      continue;
    }

    const relative = toPosixRelative(share.canonicalRoot, realChild);
    if (childStat.isDirectory()) {
      entries.push({
        name,
        relativePath: relative,
        kind: 'directory',
        size: null,
        mtimeMs: childStat.mtimeMs,
        mimeType: null,
        previewable: false
      });
    } else if (childStat.isFile()) {
      entries.push({
        name,
        relativePath: relative,
        kind: 'file',
        size: childStat.size,
        mtimeMs: childStat.mtimeMs,
        mimeType: mimeFromName(name),
        previewable: isPreviewable(name)
      });
    }
  }

  entries.sort((a, b) => {
    if (a.kind !== b.kind) {
      return a.kind === 'directory' ? -1 : 1;
    }
    return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
  });

  return entries;
}
