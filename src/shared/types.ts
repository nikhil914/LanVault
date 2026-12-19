import type { AUDIT_ACTIONS } from './constants.js';

export type SharePermissionMode = 'read-only' | 'drop-box' | 'read-write';

export type ConflictMode = 'keep-both' | 'overwrite' | 'skip';

export type DeviceStatus = 'pending' | 'approved' | 'denied' | 'disconnected' | 'expired';

export type AuditAction = (typeof AUDIT_ACTIONS)[number];

export interface NetworkAdapterInfo {
  name: string;
  address: string;
  netmask: string;
  mac: string;
  cidr: string | null;
  internal: boolean;
  kind: 'wifi' | 'ethernet' | 'hotspot' | 'loopback' | 'virtual' | 'other';
}

export interface ShareRecord {
  shareId: string;
  displayName: string;
  canonicalRoot: string;
  permission: SharePermissionMode;
  allowDeleteRename: boolean;
  createdAt: number;
  expiresAt: number | null;
  temporary: boolean;
  /** False while the folder is missing, for example on an unplugged drive. */
  available: boolean;
}

export interface PublicShare {
  shareId: string;
  displayName: string;
  permission: SharePermissionMode;
  allowDeleteRename: boolean;
  canList: boolean;
  canDownload: boolean;
  canUpload: boolean;
  canDeleteRename: boolean;
  expiresAt: number | null;
}

export interface DirectoryEntry {
  name: string;
  relativePath: string;
  kind: 'file' | 'directory';
  size: number | null;
  mtimeMs: number;
  mimeType: string | null;
  previewable: boolean;
}

export interface SessionRecord {
  sessionId: string;
  deviceId: string;
  deviceName: string;
  userAgent: string;
  remoteIp: string;
  createdAt: number;
  lastSeenAt: number;
  expiresAt: number | null;
}

export interface PublicDevice {
  deviceId: string;
  deviceName: string;
  userAgent: string;
  remoteIp: string;
  connectedAt: number;
  lastSeenAt: number;
  status: DeviceStatus;
}

export interface PairingRequest {
  requestId: string;
  deviceName: string;
  userAgent: string;
  remoteIp: string;
  createdAt: number;
  expiresAt: number;
  status: DeviceStatus;
  sessionId?: string;
}

export interface UploadSession {
  uploadId: string;
  sessionId: string;
  deviceId: string;
  shareId: string;
  relativeDir: string;
  originalName: string;
  storedName: string;
  size: number;
  chunkSize: number;
  totalChunks: number;
  receivedChunks: number[];
  sha256?: string;
  conflictMode: ConflictMode;
  createdAt: number;
  updatedAt: number;
  status: 'active' | 'completed' | 'skipped' | 'aborted';
}

export interface TransferProgressEvent {
  uploadId: string;
  shareId: string;
  fileName: string;
  deviceId: string;
  deviceName: string;
  bytesReceived: number;
  totalBytes: number;
  speedBps: number;
  etaSeconds: number | null;
  status: 'active' | 'completed' | 'skipped' | 'aborted' | 'error';
  error?: string;
}

export interface AuditEvent {
  id: string;
  timestamp: number;
  action: AuditAction;
  deviceId: string | null;
  deviceName: string | null;
  remoteIp: string | null;
  shareId: string | null;
  target: string | null;
  detail: string | null;
}

export interface ClipboardState {
  text: string;
  updatedAt: number;
  source: 'desktop' | 'mobile';
  deviceId: string | null;
  deviceName: string | null;
}

export interface NoteRecord {
  id: string;
  text: string;
  createdAt: number;
  updatedAt: number;
  source: 'desktop' | 'mobile';
  deviceName: string | null;
}

export interface ServerSettings {
  port: number;
  bindAddress: string;
  tlsEnabled: boolean;
  idleTimeoutMs: number;
  windowCastEnabled: boolean;
  autoApproveLoopback: boolean;
}

export interface PairingPublicInfo {
  pairingOpen: boolean;
  tlsEnabled: boolean;
  pinRequired: boolean;
  expiresAt: number;
}

export interface HealthResponse {
  ok: true;
  name: string;
  version: string;
  tlsEnabled: boolean;
}

export interface ApiErrorBody {
  error: {
    code: string;
    message: string;
  };
}
