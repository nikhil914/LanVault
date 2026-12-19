/**
 * LanVault WebSocket contract.
 *
 * Endpoint: GET /ws
 * Auth:
 *   - Mobile: session cookie on the upgrade request
 *   - Desktop: loopback remote address + desktop token query/header
 *
 * Casting signaling is reserved for Phase 5 and is rejected while
 * windowCastEnabled is false.
 */

export type WsRole = 'mobile' | 'desktop';

export type ClientWsMessage =
  | { type: 'ping' }
  | { type: 'clipboard:set'; text: string }
  | { type: 'cast:start'; deviceId: string; windowName: string }
  | { type: 'cast:signal'; payload: CastSignalPayload }
  | { type: 'cast:stop' };

export type ServerWsMessage =
  | { type: 'pong'; t: number }
  | { type: 'hello'; role: WsRole; deviceId?: string }
  | { type: 'session:revoked'; reason: string }
  | { type: 'shares:updated' }
  | { type: 'devices:updated' }
  | { type: 'pairing:rotated' }
  | { type: 'pair:request'; request: PairRequestNotice }
  | { type: 'pair:resolved'; requestId: string; status: 'approved' | 'denied' | 'expired' }
  | { type: 'transfer:progress'; progress: TransferProgressNotice }
  | { type: 'clipboard:updated'; text: string; updatedAt: number; source: 'desktop' | 'mobile'; deviceName: string | null }
  | { type: 'notes:updated' }
  | { type: 'audit:event'; event: AuditNotice }
  | { type: 'server:panic' }
  | { type: 'cast:signal'; payload: CastSignalPayload }
  | { type: 'cast:state'; active: boolean; windowName?: string; deviceName?: string }
  | { type: 'error'; code: string; message: string };

export interface PairRequestNotice {
  requestId: string;
  deviceName: string;
  userAgent: string;
  remoteIp: string;
  createdAt: number;
  expiresAt: number;
}

export interface TransferProgressNotice {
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

export interface AuditNotice {
  id: string;
  timestamp: number;
  action: string;
  deviceName: string | null;
  remoteIp: string | null;
  target: string | null;
}

export interface CastSignalPayload {
  kind: 'offer' | 'answer' | 'ice' | 'quality';
  deviceId?: string;
  sdp?: string;
  candidate?: {
    candidate: string;
    sdpMid: string | null;
    sdpMLineIndex: number | null;
  };
  quality?: {
    resolution: '480p' | '720p' | '1080p';
    fps: 15 | 30 | 60;
    maxBitrateKbps: number;
  };
}

export const WS_PATH = '/ws';
