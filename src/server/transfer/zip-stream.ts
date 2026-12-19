import fs from 'node:fs';
import path from 'node:path';
import archiver from 'archiver';
import type { FastifyReply } from 'fastify';
import type { ShareRecord } from '../../shared/types.js';
import { isPathInsideRoot, safeResolvePath, toPosixRelative } from '../security/safe-resolve-path.js';

function addDirectoryToArchive(
  archive: archiver.Archiver,
  share: ShareRecord,
  absoluteDir: string,
  zipPrefix: string
): void {
  const names = fs.readdirSync(absoluteDir);
  for (const name of names) {
    if (name.startsWith('.lanvault-')) continue;
    const child = path.join(absoluteDir, name);
    let real: string;
    try {
      real = fs.realpathSync.native(child);
    } catch {
      continue;
    }
    if (!isPathInsideRoot(share.canonicalRoot, real)) {
      continue;
    }
    const stat = fs.statSync(real);
    const entryName = zipPrefix ? `${zipPrefix}/${name}` : name;
    if (stat.isDirectory()) {
      archive.append('', { name: `${entryName}/` });
      addDirectoryToArchive(archive, share, real, entryName);
    } else if (stat.isFile()) {
      archive.file(real, { name: entryName });
    }
  }
}

export async function streamFolderZip(
  reply: FastifyReply,
  share: ShareRecord,
  relativePath: string
): Promise<void> {
  const absolute = safeResolvePath(share, relativePath, { mustExist: true });
  const stat = fs.statSync(absolute);
  const baseName = relativePath
    ? path.basename(absolute)
    : share.displayName.replace(/[<>:"/\\|?*\u0000]/g, '_');
  const zipName = `${baseName || 'share'}.zip`;

  reply.header('Content-Type', 'application/zip');
  reply.header('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(zipName)}`);
  reply.header('Cache-Control', 'private, no-store');
  reply.header('X-Content-Type-Options', 'nosniff');

  const archive = archiver('zip', {
    zlib: { level: 5 },
    store: false
  });

  archive.on('error', (error) => {
    reply.raw.destroy(error);
  });

  if (stat.isFile()) {
    archive.file(absolute, { name: path.basename(absolute) });
  } else if (stat.isDirectory()) {
    const prefix = relativePath ? path.basename(absolute) : '';
    if (prefix) {
      archive.append('', { name: `${prefix}/` });
    }
    addDirectoryToArchive(archive, share, absolute, prefix);
  } else {
    throw new Error('Unsupported path type for ZIP download.');
  }

  void archive.finalize();
  await reply.send(archive);
}

export function zipRootLabel(share: ShareRecord, absolutePath: string): string {
  return toPosixRelative(share.canonicalRoot, absolutePath) || share.displayName;
}
