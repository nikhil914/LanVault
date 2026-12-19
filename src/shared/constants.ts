export const APP_NAME = 'LanVault';
export const APP_VERSION = '0.2.4';

export const DEFAULT_PORT = 47821;
export const DEFAULT_CHUNK_SIZE_BYTES = 4 * 1024 * 1024;
export const MAX_CHUNK_SIZE_BYTES = 5 * 1024 * 1024;
export const MAX_JSON_BODY_BYTES = 1 * 1024 * 1024;
export const MAX_PATH_LENGTH = 4096;
export const MAX_FILENAME_LENGTH = 240;

export const PAIRING_TOKEN_TTL_MS = 15 * 60 * 1000;
export const PAIRING_REQUEST_TTL_MS = 5 * 60 * 1000;
export const PAIRING_LONG_POLL_MS = 20_000;
export const UPLOAD_CONCURRENCY = 4;
export const PIN_LENGTH = 6;
export const PIN_ATTEMPTS_PER_IP = 5;
export const PIN_FAILURES_BEFORE_ROTATE = 20;
export const MAX_PENDING_PAIRING_REQUESTS = 10;
export const MAX_PENDING_PAIRING_PER_IP = 3;
export const PIN_LOCKOUT_MS = 5 * 60 * 1000;

export const DEFAULT_IDLE_TIMEOUT_MS = 30 * 60 * 1000;
export const SESSION_COOKIE_NAME = 'lanvault_session';
export const DESKTOP_TOKEN_HEADER = 'x-lanvault-desktop-token';

export const SESSION_SWEEP_INTERVAL_MS = 15_000;
export const SHARE_SWEEP_INTERVAL_MS = 10_000;

export const RFC1918_RANGES = [
  { cidr: '10.0.0.0/8', start: '10.0.0.0', end: '10.255.255.255' },
  { cidr: '172.16.0.0/12', start: '172.16.0.0', end: '172.31.255.255' },
  { cidr: '192.168.0.0/16', start: '192.168.0.0', end: '192.168.255.255' }
] as const;

export const WINDOWS_HOTSPOT_IP = '192.168.137.1';

export const AUDIT_ACTIONS = [
  'VIEW',
  'DOWNLOAD',
  'UPLOAD',
  'DELETE',
  'RENAME',
  'MKDIR',
  'CAST_START',
  'CAST_STOP',
  'PAIR',
  'DISCONNECT',
  'CLIPBOARD',
  'PANIC'
] as const;
