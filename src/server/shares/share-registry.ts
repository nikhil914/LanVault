import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { SHARE_SWEEP_INTERVAL_MS } from '../../shared/constants.js';
import { NotFoundError, PathSecurityError } from '../../shared/errors.js';
import type { SharePermissionMode, ShareRecord } from '../../shared/types.js';
import { canonicalizeShareRoot } from '../security/safe-resolve-path.js';
import { randomUuid } from '../security/tokens.js';
import { readJsonFile, writeJsonAtomic } from '../store/persist.js';
import { isPermissionMode } from './permissions.js';

interface PersistedShare {
  shareId: string;
  displayName: string;
  canonicalRoot: string;
  permission: SharePermissionMode;
  allowDeleteRename: boolean;
  createdAt: number;
  expiresAt: number | null;
  temporary: boolean;
}

export class ShareRegistry extends EventEmitter {
  private readonly filePath: string;
  private shares = new Map<string, ShareRecord>();
  private sweeper: NodeJS.Timeout | null = null;

  constructor(dataDir: string) {
    super();
    this.filePath = path.join(dataDir, 'shares.json');
    const persisted = readJsonFile<PersistedShare[]>(this.filePath, []);
    for (const share of persisted) {
      if (!fs.existsSync(share.canonicalRoot)) {
        continue;
      }
      try {
        const canonicalRoot = canonicalizeShareRoot(share.canonicalRoot);
        this.shares.set(share.shareId, { ...share, canonicalRoot });
      } catch {
        // Drop shares whose roots can no longer be canonicalized.
      }
    }
    this.persist();
  }

  startSweeper(): void {
    if (this.sweeper) return;
    this.sweeper = setInterval(() => this.revokeExpired(), SHARE_SWEEP_INTERVAL_MS);
    this.sweeper.unref();
  }

  stopSweeper(): void {
    if (this.sweeper) {
      clearInterval(this.sweeper);
      this.sweeper = null;
    }
  }

  list(): ShareRecord[] {
    this.revokeExpired();
    return [...this.shares.values()].sort((a, b) => a.displayName.localeCompare(b.displayName));
  }

  get(shareId: string): ShareRecord {
    this.revokeExpired();
    const share = this.shares.get(shareId);
    if (!share) {
      throw new NotFoundError('Share not found.');
    }
    return share;
  }

  add(input: {
    folderPath: string;
    displayName?: string;
    permission: SharePermissionMode;
    allowDeleteRename?: boolean;
    expiresInMinutes?: number | null;
  }): ShareRecord {
    if (!isPermissionMode(input.permission)) {
      throw new PathSecurityError('Invalid permission mode.');
    }
    const canonicalRoot = canonicalizeShareRoot(input.folderPath);
    for (const existing of this.shares.values()) {
      if (existing.canonicalRoot.toLowerCase() === canonicalRoot.toLowerCase()) {
        throw new PathSecurityError('That folder is already shared.');
      }
    }

    const expiresAt =
      input.expiresInMinutes && input.expiresInMinutes > 0
        ? Date.now() + input.expiresInMinutes * 60_000
        : null;

    const share: ShareRecord = {
      shareId: randomUuid(),
      displayName: (input.displayName?.trim() || path.basename(canonicalRoot) || 'Shared folder').slice(0, 80),
      canonicalRoot,
      permission: input.permission,
      allowDeleteRename: input.permission === 'read-write' ? Boolean(input.allowDeleteRename) : false,
      createdAt: Date.now(),
      expiresAt,
      temporary: expiresAt !== null
    };
    this.shares.set(share.shareId, share);
    this.persist();
    this.emit('updated');
    return share;
  }

  update(
    shareId: string,
    patch: {
      displayName?: string;
      permission?: SharePermissionMode;
      allowDeleteRename?: boolean;
      expiresInMinutes?: number | null;
    }
  ): ShareRecord {
    const share = this.get(shareId);
    if (patch.displayName !== undefined) {
      share.displayName = patch.displayName.trim().slice(0, 80) || share.displayName;
    }
    if (patch.permission !== undefined) {
      if (!isPermissionMode(patch.permission)) {
        throw new PathSecurityError('Invalid permission mode.');
      }
      share.permission = patch.permission;
    }
    if (patch.allowDeleteRename !== undefined || patch.permission !== undefined) {
      share.allowDeleteRename =
        share.permission === 'read-write' ? Boolean(patch.allowDeleteRename ?? share.allowDeleteRename) : false;
    }
    if (patch.expiresInMinutes !== undefined) {
      share.expiresAt =
        patch.expiresInMinutes && patch.expiresInMinutes > 0
          ? Date.now() + patch.expiresInMinutes * 60_000
          : null;
      share.temporary = share.expiresAt !== null;
    }
    this.persist();
    this.emit('updated');
    return share;
  }

  remove(shareId: string): void {
    if (!this.shares.delete(shareId)) {
      throw new NotFoundError('Share not found.');
    }
    this.persist();
    this.emit('updated');
  }

  revokeTemporaryOnShutdown(): void {
    let changed = false;
    for (const [id, share] of this.shares) {
      if (share.temporary && share.expiresAt === null) {
        this.shares.delete(id);
        changed = true;
      }
    }
    if (changed) {
      this.persist();
    }
  }

  private revokeExpired(): void {
    const now = Date.now();
    let changed = false;
    for (const [id, share] of this.shares) {
      if (share.expiresAt !== null && share.expiresAt <= now) {
        this.shares.delete(id);
        changed = true;
      }
    }
    if (changed) {
      this.persist();
      this.emit('updated');
    }
  }

  private persist(): void {
    const rows: PersistedShare[] = [...this.shares.values()].map((share) => ({
      shareId: share.shareId,
      displayName: share.displayName,
      canonicalRoot: share.canonicalRoot,
      permission: share.permission,
      allowDeleteRename: share.allowDeleteRename,
      createdAt: share.createdAt,
      expiresAt: share.expiresAt,
      temporary: share.temporary
    }));
    writeJsonAtomic(this.filePath, rows);
  }
}
