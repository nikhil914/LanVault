import { EventEmitter } from 'node:events';
import {
  DEFAULT_IDLE_TIMEOUT_MS,
  MAX_PENDING_PAIRING_PER_IP,
  MAX_PENDING_PAIRING_REQUESTS,
  PAIRING_REQUEST_TTL_MS,
  PAIRING_TOKEN_TTL_MS,
  PIN_ATTEMPTS_PER_IP,
  PIN_FAILURES_BEFORE_ROTATE,
  PIN_LOCKOUT_MS,
  SESSION_SWEEP_INTERVAL_MS
} from '../../shared/constants.js';
import { AuthError, LanVaultError, NotFoundError } from '../../shared/errors.js';
import type { DeviceStatus, PairingRequest, PublicDevice, SessionRecord } from '../../shared/types.js';
import { readJsonFile, writeJsonAtomic } from '../store/persist.js';
import { generatePairingToken, generatePin, hashSessionId, randomUuid, safeEqual } from './tokens.js';

export interface PairingSecrets {
  token: string;
  pin: string;
  expiresAt: number;
}

export interface PendingApproval extends PairingRequest {
  tokenAccepted: boolean;
}

export class SessionManager extends EventEmitter {
  private pairing: PairingSecrets;
  private sessions = new Map<string, SessionRecord>();
  private requests = new Map<string, PendingApproval>();
  private pinFailures = 0;
  private readonly ipFailures = new Map<string, { count: number; lockedUntil: number }>();
  private idleTimeoutMs: number;
  private sweeper: NodeJS.Timeout | null = null;
  private pairingOpen = true;
  /** One-time cookie values for approved requests, handed out once. */
  private readonly approvedTokens = new Map<string, string>();
  private readonly storePath: string | null;
  private lastSavedAt = 0;

  /**
   * Sessions are keyed by the SHA-256 of the cookie value. Only that hash is
   * written to disk, so approved phones survive a restart without the store
   * holding anything that works as a cookie.
   */
  constructor(idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS, storePath: string | null = null) {
    super();
    this.idleTimeoutMs = idleTimeoutMs;
    this.pairing = this.freshPairing();
    this.storePath = storePath;
    this.restore();
  }

  startSweeper(): void {
    if (this.sweeper) return;
    this.sweeper = setInterval(() => this.sweep(), SESSION_SWEEP_INTERVAL_MS);
    this.sweeper.unref();
  }

  stopSweeper(): void {
    if (this.sweeper) {
      clearInterval(this.sweeper);
      this.sweeper = null;
    }
  }

  setIdleTimeoutMs(ms: number): void {
    this.idleTimeoutMs = Math.max(30_000, ms);
  }

  findById(sessionId: string): SessionRecord | null {
    return this.sessions.get(sessionId) ?? null;
  }

  getIdleTimeoutMs(): number {
    return this.idleTimeoutMs;
  }

  getPairingSecrets(): PairingSecrets {
    this.rotateIfExpired();
    return { ...this.pairing };
  }

  isPairingOpen(): boolean {
    this.rotateIfExpired();
    return this.pairingOpen;
  }

  rotatePairing(): PairingSecrets {
    this.pairing = this.freshPairing();
    this.pairingOpen = true;
    this.pinFailures = 0;
    this.ipFailures.clear();
    this.emit('pairing-rotated', this.getPairingSecrets());
    return this.getPairingSecrets();
  }

  closePairing(): void {
    this.pairingOpen = false;
  }

  createPairingRequest(input: {
    token?: string;
    pin?: string;
    deviceName: string;
    userAgent: string;
    remoteIp: string;
  }): PendingApproval {
    this.rotateIfExpired();
    if (!this.pairingOpen) {
      throw new AuthError('Pairing is closed.', 403);
    }

    const deviceName = input.deviceName.trim().slice(0, 80) || 'Unknown device';
    const userAgent = input.userAgent.slice(0, 300);
    const now = Date.now();

    this.assertIpAllowed(input.remoteIp, now);
    if (input.token) {
      if (!safeEqual(input.token, this.pairing.token) || now > this.pairing.expiresAt) {
        this.recordFailure(input.remoteIp, now);
        throw new AuthError('Pairing token is invalid or expired.', 403);
      }
    } else if (input.pin) {
      if (!safeEqual(input.pin, this.pairing.pin) || now > this.pairing.expiresAt) {
        this.recordFailure(input.remoteIp, now);
        throw new AuthError('PIN is invalid or expired.', 403);
      }
    } else {
      throw new AuthError('A pairing token or PIN is required.', 400);
    }
    this.ipFailures.delete(input.remoteIp);

    this.sweep();
    const pending = [...this.requests.values()].filter((request) => request.status === 'pending');
    if (
      pending.length >= MAX_PENDING_PAIRING_REQUESTS ||
      pending.filter((request) => request.remoteIp === input.remoteIp).length >= MAX_PENDING_PAIRING_PER_IP
    ) {
      throw new AuthError('Too many pairing requests are waiting. Approve or deny them on the PC first.', 429);
    }

    const request: PendingApproval = {
      requestId: randomUuid(),
      deviceName,
      userAgent,
      remoteIp: input.remoteIp,
      createdAt: now,
      expiresAt: now + PAIRING_REQUEST_TTL_MS,
      status: 'pending',
      tokenAccepted: true
    };
    this.requests.set(request.requestId, request);
    this.emit('pair-request', request);
    return request;
  }

  getRequest(requestId: string): PendingApproval {
    this.sweep();
    const request = this.requests.get(requestId);
    if (!request) {
      throw new NotFoundError('Pairing request not found.');
    }
    return request;
  }

  listPendingRequests(): PendingApproval[] {
    this.sweep();
    return [...this.requests.values()].filter((request) => request.status === 'pending');
  }

  approve(requestId: string): SessionRecord {
    const request = this.getRequest(requestId);
    if (request.status !== 'pending') {
      throw new LanVaultError('Pairing request is no longer pending.', 409, 'PAIRING_STATE');
    }
    const now = Date.now();
    const token = randomUuid() + randomUuid();
    const session: SessionRecord = {
      sessionId: hashSessionId(token),
      deviceId: randomUuid(),
      deviceName: request.deviceName,
      userAgent: request.userAgent,
      remoteIp: request.remoteIp,
      createdAt: now,
      lastSeenAt: now,
      expiresAt: this.idleTimeoutMs > 0 ? now + this.idleTimeoutMs : null
    };
    this.sessions.set(session.sessionId, session);
    request.status = 'approved';
    request.sessionId = session.sessionId;
    this.approvedTokens.set(request.requestId, token);
    this.save(true);
    this.emit('approved', session, request);
    this.emit('devices-updated');
    return session;
  }

  deny(requestId: string): void {
    const request = this.getRequest(requestId);
    if (request.status !== 'pending') {
      throw new LanVaultError('Pairing request is no longer pending.', 409, 'PAIRING_STATE');
    }
    request.status = 'denied';
    this.emit('denied', request);
    this.emit('devices-updated');
  }

  waitForResolution(requestId: string, timeoutMs: number): Promise<PendingApproval> {
    const current = this.getRequest(requestId);
    if (current.status !== 'pending') {
      return Promise.resolve(current);
    }
    return new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        this.off('approved', onApproved);
        this.off('denied', onSettled);
        this.off('expired', onSettled);
        resolve(this.requests.get(requestId) ?? current);
      };
      const onSettled = (request: PendingApproval) => {
        if (request.requestId === requestId) finish();
      };
      const onApproved = (_session: SessionRecord, request: PendingApproval) => onSettled(request);
      const timer = setTimeout(finish, timeoutMs);
      this.on('approved', onApproved);
      this.on('denied', onSettled);
      this.on('expired', onSettled);
    });
  }

  consumeApprovedSession(requestId: string, remoteIp: string): { session: SessionRecord; token: string } {
    const request = this.getRequest(requestId);
    const token = this.approvedTokens.get(requestId);
    if (request.status !== 'approved' || !request.sessionId || !token) {
      throw new AuthError('Pairing request is not approved.', 403);
    }
    if (request.remoteIp !== remoteIp) {
      throw new AuthError('Pairing request IP mismatch.', 403);
    }
    const session = this.sessions.get(request.sessionId);
    if (!session) {
      throw new AuthError('Session is no longer valid.', 401);
    }
    this.approvedTokens.delete(requestId);
    request.sessionId = undefined;
    return { session, token };
  }

  /** Looks a session up by its cookie value. */
  getSession(token: string | undefined): SessionRecord {
    if (!token) {
      throw new AuthError('Authentication required.');
    }
    this.sweep();
    const session = this.sessions.get(hashSessionId(token));
    if (!session) {
      throw new AuthError('Authentication required.');
    }
    return session;
  }

  touch(sessionId: string, remoteIp?: string): SessionRecord {
    const session = this.getSession(sessionId);
    if (remoteIp !== undefined && remoteIp !== session.remoteIp) {
      // A session cookie only works from the address that was approved, so a
      // copied cookie is useless from another device on the network.
      throw new AuthError('This device is not the one that was approved. Pair it again.', 401);
    }
    const now = Date.now();
    session.lastSeenAt = now;
    session.expiresAt = this.idleTimeoutMs > 0 ? now + this.idleTimeoutMs : null;
    this.save(false);
    return session;
  }

  listDevices(): PublicDevice[] {
    this.sweep();
    return [...this.sessions.values()].map((session) => ({
      deviceId: session.deviceId,
      deviceName: session.deviceName,
      userAgent: session.userAgent,
      remoteIp: session.remoteIp,
      connectedAt: session.createdAt,
      lastSeenAt: session.lastSeenAt,
      status: 'approved' as DeviceStatus
    }));
  }

  disconnectDevice(deviceId: string): SessionRecord | null {
    for (const [sessionId, session] of this.sessions) {
      if (session.deviceId === deviceId) {
        this.sessions.delete(sessionId);
        this.save(true);
        this.emit('revoked', session, 'disconnected');
        this.emit('devices-updated');
        return session;
      }
    }
    return null;
  }

  logout(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (session) {
      this.sessions.delete(sessionId);
      this.save(true);
      this.emit('revoked', session, 'logout');
      this.emit('devices-updated');
    }
  }

  panic(): void {
    const existing = [...this.sessions.values()];
    this.sessions.clear();
    this.approvedTokens.clear();
    this.save(true);
    for (const request of this.requests.values()) {
      if (request.status === 'pending') {
        request.status = 'denied';
      }
    }
    this.requests.clear();
    this.pairingOpen = false;
    this.pairing = this.freshPairing();
    for (const session of existing) {
      this.emit('revoked', session, 'panic');
    }
    this.emit('panic');
    this.emit('devices-updated');
  }

  private freshPairing(): PairingSecrets {
    return {
      token: generatePairingToken(),
      pin: generatePin(),
      expiresAt: Date.now() + PAIRING_TOKEN_TTL_MS
    };
  }

  private rotateIfExpired(): void {
    if (Date.now() > this.pairing.expiresAt) {
      this.pairing = this.freshPairing();
      this.emit('pairing-rotated', this.getPairingSecrets());
    }
  }

  private assertIpAllowed(remoteIp: string, now: number): void {
    const entry = this.ipFailures.get(remoteIp);
    if (entry && now < entry.lockedUntil) {
      throw new AuthError('Too many wrong attempts from this device. Try again later.', 429);
    }
  }

  private recordFailure(remoteIp: string, now: number): void {
    const entry = this.ipFailures.get(remoteIp) ?? { count: 0, lockedUntil: 0 };
    if (now >= entry.lockedUntil && entry.lockedUntil !== 0) {
      entry.count = 0;
      entry.lockedUntil = 0;
    }
    entry.count += 1;
    if (entry.count >= PIN_ATTEMPTS_PER_IP) {
      entry.lockedUntil = now + PIN_LOCKOUT_MS;
    }
    this.ipFailures.set(remoteIp, entry);

    // Cap guesses per PIN across all devices: after enough misses the PIN
    // changes, so nobody can keep pairing locked and brute force stays hopeless.
    this.pinFailures += 1;
    if (this.pinFailures >= PIN_FAILURES_BEFORE_ROTATE) {
      this.pairing = this.freshPairing();
      this.pinFailures = 0;
      this.emit('pairing-rotated', this.getPairingSecrets());
    }
  }

  private save(force: boolean): void {
    if (!this.storePath) return;
    const now = Date.now();
    if (!force && now - this.lastSavedAt < 60_000) return;
    this.lastSavedAt = now;
    try {
      writeJsonAtomic(this.storePath, [...this.sessions.values()]);
    } catch {
      // Losing the store only means phones pair again after a restart.
    }
  }

  private restore(): void {
    if (!this.storePath) return;
    const rows = readJsonFile<SessionRecord[]>(this.storePath, []);
    const now = Date.now();
    for (const row of Array.isArray(rows) ? rows : []) {
      if (!row || typeof row.sessionId !== 'string' || !/^[a-f0-9]{64}$/.test(row.sessionId)) continue;
      if (this.idleTimeoutMs > 0 && row.lastSeenAt + this.idleTimeoutMs <= now) continue;
      this.sessions.set(row.sessionId, row);
    }
  }

  private sweep(): void {
    const now = Date.now();
    for (const [id, request] of this.requests) {
      if (request.status === 'pending' && request.expiresAt <= now) {
        request.status = 'expired';
        this.emit('expired', request);
      }
      if (request.expiresAt + 10 * 60_000 < now) {
        this.requests.delete(id);
        this.approvedTokens.delete(id);
      }
    }
    if (this.idleTimeoutMs > 0) {
      for (const [sessionId, session] of this.sessions) {
        if (session.lastSeenAt + this.idleTimeoutMs <= now) {
          this.sessions.delete(sessionId);
          this.save(true);
          this.emit('revoked', session, 'idle-timeout');
          this.emit('devices-updated');
        }
      }
    }
  }
}
