import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { hashPool } from '../workers/hash-pool.js';
import {
  DEFAULT_CHUNK_SIZE_BYTES,
  MAX_CHUNK_SIZE_BYTES
} from '../../shared/constants.js';
import { ConflictError, LanVaultError, NotFoundError, PathSecurityError, PermissionError } from '../../shared/errors.js';
import { canDeleteRename, canList } from '../shares/permissions.js';
import type { ConflictMode, SessionRecord, ShareRecord, TransferProgressEvent, UploadSession } from '../../shared/types.js';
import { EventEmitter } from 'node:events';
import { safeResolvePath, sanitizeFileName } from '../security/safe-resolve-path.js';
import { randomUuid } from '../security/tokens.js';
import { ensureDir, readJsonFile, writeJsonAtomic } from '../store/persist.js';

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

export class ChunkedUploadManager extends EventEmitter {
  private readonly uploadsDir: string;
  private readonly sessions = new Map<string, UploadSession>();
  private readonly startedAt = new Map<string, number>();
  private readonly bytesAtStart = new Map<string, number>();
  private readonly locks = new Map<string, Promise<void>>();

  constructor(dataDir: string) {
    super();
    this.uploadsDir = path.join(dataDir, 'uploads');
    ensureDir(this.uploadsDir);
    this.restore();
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

    const originalName = sanitizeFileName(input.fileName);
    const parent = safeResolvePath(input.share, input.relativeDir || '', { mustExist: true });
    const parentStat = fs.statSync(parent);
    if (!parentStat.isDirectory()) {
      throw new PathSecurityError('Upload destination is not a directory.');
    }

    if (input.resumeUploadId) {
      const existing = this.sessions.get(input.resumeUploadId);
      if (
        existing &&
        existing.sessionId === input.session.sessionId &&
        existing.shareId === input.share.shareId &&
        existing.originalName === originalName &&
        existing.size === input.size &&
        existing.status === 'active'
      ) {
        return existing;
      }
    }

    const destinationName = this.resolveDestinationName(parent, originalName, input.conflictMode);
    if (destinationName === null) {
      const skipped: UploadSession = {
        uploadId: randomUuid(),
        sessionId: input.session.sessionId,
        deviceId: input.session.deviceId,
        shareId: input.share.shareId,
        relativeDir: input.relativeDir || '',
        originalName,
        storedName: originalName,
        size: input.size,
        chunkSize: DEFAULT_CHUNK_SIZE_BYTES,
        totalChunks: Math.max(1, Math.ceil(input.size / DEFAULT_CHUNK_SIZE_BYTES) || 1),
        receivedChunks: [],
        sha256: input.sha256,
        conflictMode: input.conflictMode,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        status: 'skipped'
      };
      return skipped;
    }

    const totalChunks = input.size === 0 ? 1 : Math.ceil(input.size / DEFAULT_CHUNK_SIZE_BYTES);
    const upload: UploadSession = {
      uploadId: randomUuid(),
      sessionId: input.session.sessionId,
      deviceId: input.session.deviceId,
      shareId: input.share.shareId,
      relativeDir: input.relativeDir || '',
      originalName,
      storedName: destinationName,
      size: input.size,
      chunkSize: DEFAULT_CHUNK_SIZE_BYTES,
      totalChunks,
      receivedChunks: [],
      sha256: input.sha256,
      conflictMode: input.conflictMode,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      status: 'active'
    };

    this.sessions.set(upload.uploadId, upload);
    ensureDir(this.chunkDir(upload.uploadId));
    this.persist(upload);
    this.startedAt.set(upload.uploadId, Date.now());
    this.bytesAtStart.set(upload.uploadId, 0);
    return upload;
  }

  async writeChunk(input: {
    uploadId: string;
    sessionId: string;
    index: number;
    expectedSha256: string;
    stream: NodeJS.ReadableStream;
    contentLength?: number;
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
    if (input.contentLength !== undefined && input.contentLength !== expectedSize) {
      throw new LanVaultError('Chunk size does not match the declared file size.', 400, 'BAD_CHUNK_SIZE');
    }
    if (expectedSize > MAX_CHUNK_SIZE_BYTES) {
      throw new LanVaultError('Chunk exceeds the maximum allowed size.', 413, 'CHUNK_TOO_LARGE');
    }

    const chunkPath = this.chunkPath(upload.uploadId, input.index);
    const tempPath = `${chunkPath}.tmp`;
    const chunks: Buffer[] = [];
    let received = 0;

    try {
      for await (const piece of input.stream) {
        const buffer = Buffer.isBuffer(piece) ? piece : Buffer.from(piece);
        received += buffer.length;
        if (received > expectedSize) {
          throw new LanVaultError('Chunk is larger than declared.', 400, 'BAD_CHUNK_SIZE');
        }
        chunks.push(buffer);
      }
    } catch (error) {
      await fsp.rm(tempPath, { force: true });
      throw error;
    }

    if (received !== expectedSize) {
      throw new LanVaultError('Chunk size does not match the declared file size.', 400, 'BAD_CHUNK_SIZE');
    }

    const body = Buffer.concat(chunks, received);
    const digest = await hashPool.sha256(body);
    if (digest !== input.expectedSha256.toLowerCase()) {
      throw new LanVaultError('Chunk checksum mismatch.', 400, 'CHECKSUM_MISMATCH');
    }

    await fsp.writeFile(tempPath, body);
    await fsp.rename(tempPath, chunkPath);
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

  async complete(input: {
    upload: UploadSession;
    share: ShareRecord;
  }): Promise<{ storedName: string; absolutePath: string }> {
    const upload = input.upload;
    if (upload.status === 'skipped') {
      return { storedName: upload.storedName, absolutePath: '' };
    }
    if (upload.status !== 'active') {
      throw new ConflictError('Upload is not active.');
    }
    if (upload.receivedChunks.length !== upload.totalChunks) {
      throw new LanVaultError('Upload is missing chunks.', 409, 'INCOMPLETE_UPLOAD');
    }
    for (let i = 0; i < upload.totalChunks; i += 1) {
      if (!upload.receivedChunks.includes(i) || !fs.existsSync(this.chunkPath(upload.uploadId, i))) {
        throw new LanVaultError('Upload is missing chunks.', 409, 'INCOMPLETE_UPLOAD');
      }
    }

    const parent = safeResolvePath(input.share, upload.relativeDir || '', { mustExist: true });
    const finalPath = safeResolvePath(input.share, path.posix.join(upload.relativeDir || '', upload.storedName), {
      forCreate: true
    });
    if (path.dirname(finalPath).toLowerCase() !== parent.toLowerCase() && process.platform === 'win32') {
      if (path.dirname(finalPath) !== parent) {
        throw new PathSecurityError('Upload destination escaped the target directory.');
      }
    }

    const partialPath = path.join(parent, `.lanvault-partial-${upload.uploadId}`);
    const hash = createHash('sha256');
    const out = fs.createWriteStream(partialPath);

    try {
      for (let i = 0; i < upload.totalChunks; i += 1) {
        const hasher = new Transform({
          transform(chunk, _encoding, callback) {
            hash.update(chunk);
            callback(null, chunk);
          }
        });
        await pipeline(fs.createReadStream(this.chunkPath(upload.uploadId, i)), hasher, out, { end: false });
      }
      await new Promise<void>((resolve, reject) => {
        out.end(() => resolve());
        out.on('error', reject);
      });
    } catch (error) {
      out.destroy();
      await fsp.rm(partialPath, { force: true });
      throw error;
    }

    const digest = hash.digest('hex');
    if (upload.sha256 && upload.sha256.toLowerCase() !== digest) {
      await fsp.rm(partialPath, { force: true });
      throw new LanVaultError('File checksum mismatch.', 400, 'CHECKSUM_MISMATCH');
    }

    if (upload.conflictMode === 'overwrite' && fs.existsSync(finalPath)) {
      await fsp.rm(finalPath, { force: true });
    }
    await fsp.rename(partialPath, finalPath);
    upload.status = 'completed';
    upload.updatedAt = Date.now();
    this.persist(upload);
    this.emitProgress(upload, 'completed');
    await this.cleanupChunks(upload.uploadId);
    return { storedName: upload.storedName, absolutePath: finalPath };
  }

  async abort(uploadId: string, sessionId: string): Promise<void> {
    const upload = this.get(uploadId, sessionId);
    upload.status = 'aborted';
    this.persist(upload);
    this.emitProgress(upload, 'aborted');
    this.sessions.delete(uploadId);
    await this.cleanupChunks(uploadId);
    await fsp.rm(this.metaPath(uploadId), { force: true });
  }

  abortAllForSession(sessionId: string): void {
    for (const upload of this.sessions.values()) {
      if (upload.sessionId === sessionId && upload.status === 'active') {
        upload.status = 'aborted';
        void this.cleanupChunks(upload.uploadId);
        this.sessions.delete(upload.uploadId);
      }
    }
  }

  private async withLock(uploadId: string, work: () => Promise<void>): Promise<void> {
    const previous = this.locks.get(uploadId) ?? Promise.resolve();
    let release: () => void = () => undefined;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.locks.set(uploadId, previous.then(() => current));
    await previous;
    try {
      await work();
    } finally {
      release();
    }
  }

  private resolveDestinationName(parent: string, originalName: string, mode: ConflictMode): string | null {
    const target = path.join(parent, originalName);
    if (!fs.existsSync(target)) {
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
    const started = this.startedAt.get(upload.uploadId) ?? upload.createdAt;
    const elapsedSec = Math.max((Date.now() - started) / 1000, 0.001);
    const speedBps = bytesReceived / elapsedSec;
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

  private chunkDir(uploadId: string): string {
    return path.join(this.uploadsDir, uploadId);
  }

  private chunkPath(uploadId: string, index: number): string {
    return path.join(this.chunkDir(uploadId), `chunk-${String(index).padStart(6, '0')}.part`);
  }

  private metaPath(uploadId: string): string {
    return path.join(this.chunkDir(uploadId), 'meta.json');
  }

  private persist(upload: UploadSession): void {
    ensureDir(this.chunkDir(upload.uploadId));
    writeJsonAtomic(this.metaPath(upload.uploadId), upload);
  }

  private restore(): void {
    if (!fs.existsSync(this.uploadsDir)) return;
    for (const uploadId of fs.readdirSync(this.uploadsDir)) {
      const meta = readJsonFile<UploadSession | null>(this.metaPath(uploadId), null);
      if (meta && meta.status === 'active') {
        this.sessions.set(meta.uploadId, meta);
      }
    }
  }

  private async cleanupChunks(uploadId: string): Promise<void> {
    await fsp.rm(this.chunkDir(uploadId), { recursive: true, force: true });
  }
}
