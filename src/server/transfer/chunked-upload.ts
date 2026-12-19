import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { DEFAULT_CHUNK_SIZE_BYTES, MAX_CHUNK_SIZE_BYTES } from '../../shared/constants.js';
import { ConflictError, LanVaultError, NotFoundError, PathSecurityError, PermissionError } from '../../shared/errors.js';
import type { ConflictMode, SessionRecord, ShareRecord, TransferProgressEvent, UploadSession } from '../../shared/types.js';
import { safeResolvePath, sanitizeFileName } from '../security/safe-resolve-path.js';
import { randomUuid } from '../security/tokens.js';
import { canDeleteRename, canList } from '../shares/permissions.js';
import { ensureDir, readJsonFile, writeJsonAtomic } from '../store/persist.js';

export const STALE_UPLOAD_MS = 24 * 60 * 60 * 1000;
const SWEEP_INTERVAL_MS = 60 * 60 * 1000;
const PARTIAL_PREFIX = '.lanvault-partial-';

export interface UploadInitInput {
  share: ShareRecord;
  session: SessionRecord;
  relativeDir: string;
  fileName: string;
  size: number;
  sha256?: string;
  conflictMode: ConflictMode;
  resumeUploadId?: string;
}

type ShareLookup = (shareId: string) => ShareRecord | null;

/**
 * Chunked uploads write every chunk straight into one preallocated partial
 * file next to its destination, so completing an upload is a rename rather
 * than a second full copy of the data.
 */
export class ChunkedUploadManager extends EventEmitter {
  private readonly uploadsDir: string;
  private readonly sessions = new Map<string, UploadSession>();
  private readonly startedAt = new Map<string, { at: number; bytes: number }>();
  private readonly locks = new Map<string, Promise<void>>();
  private readonly completions = new Map<string, Promise<{ storedName: string; absolutePath: string }>>();
  private sweeper: NodeJS.Timeout | null = null;
  private shareLookup: ShareLookup = () => null;

  constructor(dataDir: string) {
    super();
    this.uploadsDir = path.join(dataDir, 'uploads');
    ensureDir(this.uploadsDir);
    this.restore();
  }

  setShareLookup(lookup: ShareLookup): void {
    this.shareLookup = lookup;
  }

  startSweeper(): void {
    if (this.sweeper) return;
    void this.sweepStale();
    this.sweeper = setInterval(() => void this.sweepStale(), SWEEP_INTERVAL_MS);
    this.sweeper.unref();
  }

  stopSweeper(): void {
    if (this.sweeper) {
      clearInterval(this.sweeper);
      this.sweeper = null;
    }
  }

  get(uploadId: string, sessionId: string): UploadSession {
    const upload = this.sessions.get(uploadId);
    if (!upload || upload.sessionId !== sessionId) {
      throw new NotFoundError('Upload session not found.');
    }
    return upload;
  }

  init(input: UploadInitInput): UploadSession {
    if (!Number.isFinite(input.size) || input.size < 0 || input.size > Number.MAX_SAFE_INTEGER) {
      throw new LanVaultError('Invalid file size.', 400, 'INVALID_SIZE');
    }
    if (!['keep-both', 'overwrite', 'skip'].includes(input.conflictMode)) {
      throw new LanVaultError('Invalid conflict mode.', 400, 'INVALID_CONFLICT');
    }
    if (input.conflictMode === 'overwrite' && !canDeleteRename(input.share)) {
      throw new PermissionError('Overwriting needs a Read-Write share with Delete & Rename turned on.');
    }
    if (input.conflictMode === 'skip' && !canList(input.share)) {
      throw new PermissionError('Upload-only folders always keep both files.');
    }
    if (input.sha256 !== undefined && !/^[a-f0-9]{64}$/i.test(input.sha256)) {
      throw new LanVaultError('File SHA-256 must be 64 hex characters.', 400, 'BAD_CHECKSUM');
    }

    const originalName = sanitizeFileName(input.fileName);
    const parent = safeResolvePath(input.share, input.relativeDir || '', { mustExist: true });
    if (!fs.statSync(parent).isDirectory()) {
      throw new PathSecurityError('Upload destination is not a directory.');
    }

    if (input.resumeUploadId) {
      const existing = this.sessions.get(input.resumeUploadId);
      if (
        existing &&
        existing.sessionId === input.session.sessionId &&
        existing.shareId === input.share.shareId &&
        existing.relativeDir === (input.relativeDir || '') &&
        existing.originalName === originalName &&
        existing.size === input.size &&
        existing.status === 'active' &&
        fs.existsSync(this.partialPath(parent, existing.uploadId))
      ) {
        return existing;
      }
    }

    const totalChunks = input.size === 0 ? 1 : Math.ceil(input.size / DEFAULT_CHUNK_SIZE_BYTES);
    const base = {
      uploadId: randomUuid(),
      sessionId: input.session.sessionId,
      deviceId: input.session.deviceId,
      shareId: input.share.shareId,
      relativeDir: input.relativeDir || '',
      originalName,
      size: input.size,
      chunkSize: DEFAULT_CHUNK_SIZE_BYTES,
      totalChunks,
      receivedChunks: [] as number[],
      sha256: input.sha256?.toLowerCase(),
      conflictMode: input.conflictMode,
      createdAt: Date.now(),
      updatedAt: Date.now()
    };

    const destinationName = this.resolveDestinationName(parent, originalName, input.conflictMode);
    if (destinationName === null) {
      return { ...base, storedName: originalName, status: 'skipped' };
    }

    assertFreeSpace(parent, input.size);
    const upload: UploadSession = { ...base, storedName: destinationName, status: 'active' };
    const partial = this.partialPath(parent, upload.uploadId);
    const fd = fs.openSync(partial, 'w');
    try {
      fs.ftruncateSync(fd, input.size);
    } finally {
      fs.closeSync(fd);
    }

    this.sessions.set(upload.uploadId, upload);
    this.persist(upload);
    this.startedAt.set(upload.uploadId, { at: Date.now(), bytes: 0 });
    return upload;
  }

  async writeChunk(input: {
    uploadId: string;
    sessionId: string;
    index: number;
    expectedSha256: string;
    body: Buffer;
  }): Promise<UploadSession> {
    const upload = this.get(input.uploadId, input.sessionId);
    if (upload.status !== 'active') {
      throw new ConflictError('Upload is not active.');
    }
    if (!Number.isInteger(input.index) || input.index < 0 || input.index >= upload.totalChunks) {
      throw new LanVaultError('Chunk index is out of range.', 400, 'BAD_CHUNK');
    }
    if (!/^[a-f0-9]{64}$/i.test(input.expectedSha256)) {
      throw new LanVaultError('Chunk SHA-256 header is required.', 400, 'BAD_CHECKSUM');
    }
    const expectedSize = this.expectedChunkSize(upload, input.index);
    if (expectedSize > MAX_CHUNK_SIZE_BYTES) {
      throw new LanVaultError('Chunk exceeds the maximum allowed size.', 413, 'CHUNK_TOO_LARGE');
    }
    if (input.body.length !== expectedSize) {
      throw new LanVaultError('Chunk size does not match the declared file size.', 400, 'BAD_CHUNK_SIZE');
    }
    const digest = createHash('sha256').update(input.body).digest('hex');
    if (digest !== input.expectedSha256.toLowerCase()) {
      throw new LanVaultError('Chunk checksum mismatch.', 400, 'CHECKSUM_MISMATCH');
    }

    const partial = this.partialFor(upload);
    const handle = await fsp.open(partial, 'r+');
    try {
      await handle.write(input.body, 0, input.body.length, input.index * upload.chunkSize);
    } finally {
      await handle.close();
    }

    await this.withLock(upload.uploadId, async () => {
      if (!upload.receivedChunks.includes(input.index)) {
        upload.receivedChunks.push(input.index);
        upload.receivedChunks.sort((a, b) => a - b);
      }
      upload.updatedAt = Date.now();
      this.persist(upload);
    });
    this.emitProgress(upload, 'active');
    return upload;
  }

  complete(input: { upload: UploadSession; share: ShareRecord }): Promise<{ storedName: string; absolutePath: string }> {
    const upload = input.upload;
    if (upload.status === 'skipped') {
      return Promise.resolve({ storedName: upload.storedName, absolutePath: '' });
    }
    // A second tap on "complete" waits for the first one instead of racing it.
    const running = this.completions.get(upload.uploadId);
    if (running) return running;
    const work = this.finish(upload, input.share).finally(() => this.completions.delete(upload.uploadId));
    this.completions.set(upload.uploadId, work);
    return work;
  }

  private async finish(upload: UploadSession, share: ShareRecord): Promise<{ storedName: string; absolutePath: string }> {
    const parent = safeResolvePath(share, upload.relativeDir || '', { mustExist: true });
    if (upload.status === 'completed') {
      return { storedName: upload.storedName, absolutePath: path.join(parent, upload.storedName) };
    }
    if (upload.status !== 'active') {
      throw new ConflictError('Upload is not active.');
    }
    const missing = Array.from({ length: upload.totalChunks }, (_, i) => i).some((i) => !upload.receivedChunks.includes(i));
    if (missing) {
      throw new LanVaultError('Upload is missing chunks.', 409, 'INCOMPLETE_UPLOAD');
    }

    const partial = this.partialPath(parent, upload.uploadId);
    if (!fs.existsSync(partial)) {
      throw new LanVaultError('Upload data is missing. Start the upload again.', 409, 'INCOMPLETE_UPLOAD');
    }
    if (upload.sha256) {
      const digest = await hashFile(partial);
      if (digest !== upload.sha256) {
        await this.discard(upload);
        throw new LanVaultError('File checksum mismatch.', 400, 'CHECKSUM_MISMATCH');
      }
    }

    // The destination may have changed while the upload ran.
    let storedName = upload.storedName;
    if (upload.conflictMode !== 'overwrite' && fs.existsSync(path.join(parent, storedName))) {
      storedName = this.resolveDestinationName(parent, upload.originalName, 'keep-both') ?? storedName;
    }
    const finalPath = safeResolvePath(share, path.posix.join(upload.relativeDir || '', storedName), { forCreate: true });
    if (path.dirname(finalPath).toLowerCase() !== parent.toLowerCase()) {
      throw new PathSecurityError('Upload destination escaped the target directory.');
    }

    if (upload.conflictMode === 'overwrite' && fs.existsSync(finalPath)) {
      if (fs.statSync(finalPath).isDirectory()) {
        throw new ConflictError('A folder with that name already exists.');
      }
      await fsp.rm(finalPath, { force: true });
    }
    await fsp.rename(partial, finalPath);
    upload.storedName = storedName;
    upload.status = 'completed';
    upload.updatedAt = Date.now();
    this.emitProgress(upload, 'completed');
    this.sessions.delete(upload.uploadId);
    this.startedAt.delete(upload.uploadId);
    await fsp.rm(this.metaDir(upload.uploadId), { recursive: true, force: true });
    return { storedName, absolutePath: finalPath };
  }

  async abort(uploadId: string, sessionId: string): Promise<void> {
    const upload = this.get(uploadId, sessionId);
    upload.status = 'aborted';
    this.emitProgress(upload, 'aborted');
    await this.discard(upload);
  }

  abortAllForSession(sessionId: string): void {
    for (const upload of [...this.sessions.values()]) {
      if (upload.sessionId === sessionId && upload.status === 'active') {
        upload.status = 'aborted';
        this.emitProgress(upload, 'aborted');
        void this.discard(upload);
      }
    }
  }

  /** Removes uploads nobody has touched for a day, and leftovers from older versions. */
  async sweepStale(now = Date.now()): Promise<void> {
    let names: string[] = [];
    try {
      names = await fsp.readdir(this.uploadsDir);
    } catch {
      return;
    }
    for (const uploadId of names) {
      const live = this.sessions.get(uploadId);
      if (live) {
        if (now - live.updatedAt > STALE_UPLOAD_MS) {
          live.status = 'aborted';
          await this.discard(live);
        }
        continue;
      }
      const meta = readJsonFile<UploadSession | null>(path.join(this.metaDir(uploadId), 'meta.json'), null);
      if (meta) {
        this.removePartial(meta);
      }
      await fsp.rm(this.metaDir(uploadId), { recursive: true, force: true });
    }
  }

  private async discard(upload: UploadSession): Promise<void> {
    this.sessions.delete(upload.uploadId);
    this.startedAt.delete(upload.uploadId);
    this.removePartial(upload);
    await fsp.rm(this.metaDir(upload.uploadId), { recursive: true, force: true });
  }

  private removePartial(upload: UploadSession): void {
    const share = this.shareLookup(upload.shareId);
    if (!share) return;
    try {
      const parent = safeResolvePath(share, upload.relativeDir || '', { mustExist: true });
      fs.rmSync(this.partialPath(parent, upload.uploadId), { force: true });
    } catch {
      // The folder is gone or no longer shared; nothing to clean.
    }
  }

  private async withLock(uploadId: string, work: () => Promise<void>): Promise<void> {
    const previous = this.locks.get(uploadId) ?? Promise.resolve();
    let release: () => void = () => undefined;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = previous.then(() => current);
    this.locks.set(uploadId, chained);
    await previous;
    try {
      await work();
    } finally {
      release();
      if (this.locks.get(uploadId) === chained) {
        this.locks.delete(uploadId);
      }
    }
  }

  private resolveDestinationName(parent: string, originalName: string, mode: ConflictMode): string | null {
    if (!fs.existsSync(path.join(parent, originalName))) {
      return originalName;
    }
    if (mode === 'skip') {
      return null;
    }
    if (mode === 'overwrite') {
      return originalName;
    }
    const ext = path.extname(originalName);
    const base = path.basename(originalName, ext);
    for (let i = 1; i < 10_000; i += 1) {
      const candidate = `${base} (${i})${ext}`;
      if (!fs.existsSync(path.join(parent, candidate))) {
        return candidate;
      }
    }
    throw new ConflictError('Unable to find an available file name.');
  }

  private expectedChunkSize(upload: UploadSession, index: number): number {
    if (upload.size === 0) {
      return 0;
    }
    if (index < upload.totalChunks - 1) {
      return upload.chunkSize;
    }
    const remainder = upload.size % upload.chunkSize;
    return remainder === 0 ? upload.chunkSize : remainder;
  }

  private emitProgress(upload: UploadSession, status: TransferProgressEvent['status']): void {
    const bytesReceived = upload.receivedChunks.reduce((sum, index) => sum + this.expectedChunkSize(upload, index), 0);
    const start = this.startedAt.get(upload.uploadId) ?? { at: upload.createdAt, bytes: 0 };
    const elapsedSec = Math.max((Date.now() - start.at) / 1000, 0.001);
    const speedBps = Math.max(bytesReceived - start.bytes, 0) / elapsedSec;
    const remaining = Math.max(upload.size - bytesReceived, 0);
    const event: TransferProgressEvent = {
      uploadId: upload.uploadId,
      shareId: upload.shareId,
      fileName: upload.originalName,
      deviceId: upload.deviceId,
      deviceName: '',
      bytesReceived,
      totalBytes: upload.size,
      speedBps,
      etaSeconds: speedBps > 0 ? remaining / speedBps : null,
      status
    };
    this.emit('progress', event);
  }

  private partialFor(upload: UploadSession): string {
    const share = this.shareLookup(upload.shareId);
    if (!share) {
      throw new NotFoundError('Share not found.');
    }
    const parent = safeResolvePath(share, upload.relativeDir || '', { mustExist: true });
    const partial = this.partialPath(parent, upload.uploadId);
    if (!fs.existsSync(partial)) {
      throw new LanVaultError('Upload data is missing. Start the upload again.', 409, 'INCOMPLETE_UPLOAD');
    }
    return partial;
  }

  private partialPath(parent: string, uploadId: string): string {
    return path.join(parent, `${PARTIAL_PREFIX}${uploadId}`);
  }

  private metaDir(uploadId: string): string {
    return path.join(this.uploadsDir, uploadId);
  }

  private persist(upload: UploadSession): void {
    ensureDir(this.metaDir(upload.uploadId));
    writeJsonAtomic(path.join(this.metaDir(upload.uploadId), 'meta.json'), upload);
  }

  private restore(): void {
    if (!fs.existsSync(this.uploadsDir)) return;
    for (const uploadId of fs.readdirSync(this.uploadsDir)) {
      const meta = readJsonFile<UploadSession | null>(path.join(this.metaDir(uploadId), 'meta.json'), null);
      if (meta && meta.status === 'active') {
        this.sessions.set(meta.uploadId, meta);
      }
    }
  }
}

function assertFreeSpace(dir: string, bytes: number): void {
  if (bytes === 0 || typeof fs.statfsSync !== 'function') return;
  try {
    const stats = fs.statfsSync(dir);
    const free = Number(stats.bavail) * Number(stats.bsize);
    if (free < bytes) {
      throw new LanVaultError('Not enough free space on the PC for this file.', 507, 'INSUFFICIENT_STORAGE');
    }
  } catch (error) {
    if (error instanceof LanVaultError) throw error;
  }
}

async function hashFile(filePath: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(filePath, { highWaterMark: 1024 * 1024 })) {
    hash.update(chunk as Buffer);
  }
  return hash.digest('hex');
}
