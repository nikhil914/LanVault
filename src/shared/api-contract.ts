/**
 * LanVault HTTP API contract.
 *
 * All routes are served from the Windows host. Mobile clients authenticate with
 * the HttpOnly SameSite=Strict session cookie. Desktop console routes require
 * loopback plus the per-process desktop token header.
 *
 * Real Windows paths never appear in mobile responses. Shares are addressed by
 * opaque shareId values. Relative paths are always POSIX-style (`folder/file`).
 */

export const API = {
  health: 'GET /api/health',
  pairInfo: 'GET /api/pair/info',
  pairRequest: 'POST /api/pair/request',
  pairStatus: 'GET /api/pair/status/:requestId',
  sessionMe: 'GET /api/session/me',
  sessionLogout: 'POST /api/session/logout',

  shares: 'GET /api/shares',
  shareList: 'GET /api/shares/:shareId/list',
  shareFile: 'GET /api/shares/:shareId/file',
  shareDownload: 'GET /api/shares/:shareId/download',
  shareZip: 'GET /api/shares/:shareId/zip',
  sharePreview: 'GET /api/shares/:shareId/preview',
  shareMkdir: 'POST /api/shares/:shareId/mkdir',
  shareRename: 'POST /api/shares/:shareId/rename',
  shareDelete: 'DELETE /api/shares/:shareId/entry',

  uploadInit: 'POST /api/uploads/init',
  uploadStatus: 'GET /api/uploads/:uploadId',
  uploadChunk: 'PUT /api/uploads/:uploadId/chunks/:index',
  uploadComplete: 'POST /api/uploads/:uploadId/complete',
  uploadAbort: 'DELETE /api/uploads/:uploadId',

  clipboardGet: 'GET /api/clipboard',
  clipboardSet: 'POST /api/clipboard',
  notesList: 'GET /api/notes',
  notesCreate: 'POST /api/notes',
  notesDelete: 'DELETE /api/notes/:id',

  desktopState: 'GET /api/desktop/state',
  desktopAdapters: 'GET /api/desktop/adapters',
  desktopStart: 'POST /api/desktop/server/start',
  desktopStop: 'POST /api/desktop/server/stop',
  desktopPanic: 'POST /api/desktop/panic',
  desktopSharesCreate: 'POST /api/desktop/shares',
  desktopSharesUpdate: 'PATCH /api/desktop/shares/:shareId',
  desktopSharesDelete: 'DELETE /api/desktop/shares/:shareId',
  desktopPairRotate: 'POST /api/desktop/pair/rotate',
  desktopPairApprove: 'POST /api/desktop/pair/approve',
  desktopPairDeny: 'POST /api/desktop/pair/deny',
  desktopDeviceDisconnect: 'POST /api/desktop/devices/:deviceId/disconnect',
  desktopAudit: 'GET /api/desktop/audit',
  desktopClipboard: 'POST /api/desktop/clipboard',
  desktopFirewall: 'GET /api/desktop/firewall',
  desktopQr: 'GET /api/desktop/qr',
  desktopSettings: 'PATCH /api/desktop/settings'
} as const;

export interface PairRequestBody {
  token?: string;
  pin?: string;
  deviceName: string;
}

export interface PairRequestResponse {
  requestId: string;
  status: 'pending';
  expiresAt: number;
}

export interface PairStatusResponse {
  requestId: string;
  status: 'pending' | 'approved' | 'denied' | 'expired';
  deviceName: string;
}

export interface UploadInitBody {
  shareId: string;
  relativeDir: string;
  fileName: string;
  size: number;
  sha256?: string;
  conflictMode: 'keep-both' | 'overwrite' | 'skip';
  resumeUploadId?: string;
}

export interface UploadInitResponse {
  uploadId: string;
  chunkSize: number;
  totalChunks: number;
  receivedChunks: number[];
  storedName: string;
  status: 'active' | 'skipped';
}

export interface MkdirBody {
  path: string;
  name: string;
}

export interface RenameBody {
  path: string;
  newName: string;
}

export interface ClipboardBody {
  text: string;
}

export interface DesktopShareCreateBody {
  folderPath: string;
  displayName?: string;
  permission: 'read-only' | 'drop-box' | 'read-write';
  allowDeleteRename?: boolean;
  expiresInMinutes?: number | null;
}

export interface DesktopShareUpdateBody {
  displayName?: string;
  permission?: 'read-only' | 'drop-box' | 'read-write';
  allowDeleteRename?: boolean;
  expiresInMinutes?: number | null;
}

export interface DesktopStartBody {
  bindAddress: string;
  port?: number;
  tlsEnabled?: boolean;
}

export interface DesktopSettingsBody {
  idleTimeoutMs?: number;
  tlsEnabled?: boolean;
  windowCastEnabled?: boolean;
  port?: number;
}
