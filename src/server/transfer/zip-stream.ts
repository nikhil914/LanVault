import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import archiver from 'archiver';
import type { FastifyReply } from 'fastify';
import type { ShareRecord } from '../../shared/types.js';
import { isPathInsideRoot, safeResolvePath, toPosixRelative } from '../security/safe-resolve-path.js';

const COMPRESSED = new Set([
  '.jpg', '.jpeg', '.png', '.gif', '.webp', '.heic', '.mp4', '.mkv', '.mov', '.webm', '.avi',
  '.mp3', '.m4a', '.aac', '.ogg', '.flac', '.zip', '.7z', '.rar', '.gz', '.xz', '.pdf', '.docx', '.xlsx', '.pptx'
]);

/** Already-compressed files are stored as-is; deflating them again only burns CPU. */
function isCompressed(name: string): boolean {
  return COMPRESSED.has(path.extname(name).toLowerCase());
}

/**
 * Walks a folder without blocking the event loop. Junctions and symlinks are
 * followed only when they stay inside the share, and every real folder is
 * visited once, so a link back to a parent can't loop forever.
 */
async function addDirectoryToArchive(
  archive: archiver.Archiver,
  share: ShareRecord,
  absoluteDir: string,
  zipPrefix: string,
  visited: Set<string>
): Promise<void> {
  const realDir = await fsp.realpath(absoluteDir);
  const key = process.platform === 'win32' ? realDir.toLowerCase() : realDir;
  if (visited.has(key)) return;
  visited.add(key);

  const names = await fsp.readdir(absoluteDir);
  for (const name of names) {
    if (name.startsWith('.lanvault-')) continue;
    const child = path.join(absoluteDir, name);
    let real: string;
    let stat: fs.Stats;
    try {
      real = await fsp.realpath(child);
      stat = await fsp.stat(real);
    } catch {
      continue;
    }
    if (!isPathInsideRoot(share.canonicalRoot, real)) {
      continue;
    }
    const entryName = zipPrefix ? `${zipPrefix}/${name}` : name;
    if (stat.isDirectory()) {
      archive.append('', { name: `${entryName}/` });
      await addDirectoryToArchive(archive, share, real, entryName, visited);
    } else if (stat.isFile()) {
      archive.file(real, { name: entryName, store: isCompressed(name) } as archiver.ZipEntryData);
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
    archive.file(absolute, { name: path.basename(absolute), store: isCompressed(absolute) } as archiver.ZipEntryData);
  } else if (stat.isDirectory()) {
    const prefix = relativePath ? path.basename(absolute) : '';
    if (prefix) {
      archive.append('', { name: `${prefix}/` });
    }
  } else {
    throw new Error('Unsupported path type for ZIP download.');
  }

  // Start sending right away; the walk keeps adding entries as it goes.
  const sending = reply.send(archive);
  if (stat.isDirectory()) {
    const prefix = relativePath ? path.basename(absolute) : '';
    try {
      await addDirectoryToArchive(archive, share, absolute, prefix, new Set());
    } catch (error) {
      archive.abort();
      reply.raw.destroy(error as Error);
      return;
    }
  }
  void archive.finalize();
  await sending;
}

export function zipRootLabel(share: ShareRecord, absolutePath: string): string {
  return toPosixRelative(share.canonicalRoot, absolutePath) || share.displayName;
}
