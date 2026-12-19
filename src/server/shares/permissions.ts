import { PermissionError } from '../../shared/errors.js';
import type { PublicShare, SharePermissionMode, ShareRecord } from '../../shared/types.js';

export function canList(share: ShareRecord): boolean {
  return share.permission === 'read-only' || share.permission === 'read-write';
}

export function canDownload(share: ShareRecord): boolean {
  return share.permission === 'read-only' || share.permission === 'read-write';
}

export function canUpload(share: ShareRecord): boolean {
  return share.permission === 'drop-box' || share.permission === 'read-write';
}

export function canMkdir(share: ShareRecord): boolean {
  return share.permission === 'read-write' || share.permission === 'drop-box';
}

export function canDeleteRename(share: ShareRecord): boolean {
  return share.permission === 'read-write' && share.allowDeleteRename;
}

export function assertList(share: ShareRecord): void {
  if (!canList(share)) {
    throw new PermissionError('This share is upload-only. Existing files cannot be listed.');
  }
}

export function assertDownload(share: ShareRecord): void {
  if (!canDownload(share)) {
    throw new PermissionError('This share does not allow downloads.');
  }
}

export function assertUpload(share: ShareRecord): void {
  if (!canUpload(share)) {
    throw new PermissionError('This share is read-only.');
  }
}

export function assertMkdir(share: ShareRecord): void {
  if (!canMkdir(share)) {
    throw new PermissionError('This share does not allow creating folders.');
  }
}

export function assertDeleteRename(share: ShareRecord): void {
  if (!canDeleteRename(share)) {
    throw new PermissionError('Delete and rename are disabled for this share.');
  }
}

export function toPublicShare(share: ShareRecord): PublicShare {
  return {
    shareId: share.shareId,
    displayName: share.displayName,
    permission: share.permission,
    allowDeleteRename: share.allowDeleteRename,
    canList: canList(share),
    canDownload: canDownload(share),
    canUpload: canUpload(share),
    canDeleteRename: canDeleteRename(share),
    expiresAt: share.expiresAt
  };
}

export function isPermissionMode(value: string): value is SharePermissionMode {
  return value === 'read-only' || value === 'drop-box' || value === 'read-write';
}
