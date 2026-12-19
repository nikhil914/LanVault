import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import { DESKTOP_TOKEN_HEADER, SESSION_COOKIE_NAME } from '../../shared/constants.js';
import type { CastSignalPayload, ServerWsMessage, WsRole } from '../../shared/ws-contract.js';
import { WS_PATH } from '../../shared/ws-contract.js';
import { isAllowedLanAddress, isLoopbackAddress, normalizeRemoteAddress } from '../network/private-ip.js';
import { safeEqual } from '../security/tokens.js';
import type { SessionManager } from '../security/sessions.js';

interface ClientMeta {
  role: WsRole;
  sessionId?: string;
  deviceId?: string;
}

type LanSocket = WebSocket & { lanMeta?: ClientMeta };

export class WebSocketHub {
  private readonly wss: WebSocketServer;
  private readonly clients = new Map<WebSocket, ClientMeta>();
  private readonly sessions: SessionManager;
  private desktopToken: string;
  private castEnabled = false;
  private castTargetDeviceId: string | null = null;
  private castWindowName: string | null = null;
  castAuditHandler: ((action: 'CAST_START' | 'CAST_STOP', windowName: string | null, deviceId: string | null) => void) | null =
    null;

  constructor(sessions: SessionManager, desktopToken: string) {
    this.sessions = sessions;
    this.desktopToken = desktopToken;
    this.wss = new WebSocketServer({ noServer: true });
    this.wss.on('connection', (socket: LanSocket) => {
      const meta = socket.lanMeta;
      if (!meta) {
        socket.close(4002, 'missing-meta');
        return;
      }
      this.clients.set(socket, meta);
      this.send(socket, { type: 'hello', role: meta.role, deviceId: meta.deviceId });
      socket.on('message', (raw: RawData) => this.onMessage(socket, raw.toString()));
      socket.on('close', () => this.clients.delete(socket));
      socket.on('error', () => this.clients.delete(socket));
    });

    this.sessions.on('revoked', (session: { sessionId: string }, reason: string) => {
      this.broadcastToSession(session.sessionId, { type: 'session:revoked', reason });
      this.closeSession(session.sessionId);
    });
    this.sessions.on('pair-request', (request) => {
      this.broadcastDesktop({
        type: 'pair:request',
        request: {
          requestId: request.requestId,
          deviceName: request.deviceName,
          userAgent: request.userAgent,
          remoteIp: request.remoteIp,
          createdAt: request.createdAt,
          expiresAt: request.expiresAt
        }
      });
    });
    this.sessions.on('devices-updated', () => {
      this.broadcastDesktop({ type: 'devices:updated' });
    });
    this.sessions.on('panic', () => {
      this.broadcastAll({ type: 'server:panic' });
      this.closeAll();
    });
  }

  setDesktopToken(token: string): void {
    this.desktopToken = token;
  }

  setCastEnabled(enabled: boolean): void {
    this.castEnabled = enabled;
  }

  handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    const url = new URL(request.url ?? '/', 'http://lanvault.local');
    if (url.pathname !== WS_PATH) {
      socket.destroy();
      return;
    }

    const remote = normalizeRemoteAddress(request.socket.remoteAddress).normalized;
    if (!isAllowedLanAddress(request.socket.remoteAddress)) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const desktopToken =
      url.searchParams.get('desktopToken') ??
      (typeof request.headers[DESKTOP_TOKEN_HEADER] === 'string' ? request.headers[DESKTOP_TOKEN_HEADER] : '');

    if (desktopToken && isLoopbackAddress(request.socket.remoteAddress) && safeEqual(desktopToken, this.desktopToken)) {
      this.wss.handleUpgrade(request, socket, head, (ws) => {
        const lanWs = ws as LanSocket;
        lanWs.lanMeta = { role: 'desktop' };
        this.wss.emit('connection', lanWs, request);
      });
      return;
    }

    const cookieHeader = request.headers.cookie ?? '';
    const sessionId = readCookie(cookieHeader, SESSION_COOKIE_NAME);
    try {
      const session = this.sessions.getSession(sessionId);
      this.sessions.touch(session.sessionId);
      this.wss.handleUpgrade(request, socket, head, (ws) => {
        const lanWs = ws as LanSocket;
        lanWs.lanMeta = {
          role: 'mobile',
          sessionId: session.sessionId,
          deviceId: session.deviceId
        };
        this.wss.emit('connection', lanWs, request);
      });
    } catch {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
    }

    void remote;
  }

  broadcastAll(message: ServerWsMessage): void {
    for (const socket of this.clients.keys()) {
      this.send(socket, message);
    }
  }

  broadcastDesktop(message: ServerWsMessage): void {
    for (const [socket, meta] of this.clients) {
      if (meta.role === 'desktop') {
        this.send(socket, message);
      }
    }
  }

  broadcastMobile(message: ServerWsMessage): void {
    for (const [socket, meta] of this.clients) {
      if (meta.role === 'mobile') {
        this.send(socket, message);
      }
    }
  }

  broadcastToSession(sessionId: string, message: ServerWsMessage): void {
    for (const [socket, meta] of this.clients) {
      if (meta.sessionId === sessionId) {
        this.send(socket, message);
      }
    }
  }

  closeAll(): void {
    for (const socket of this.clients.keys()) {
      socket.close(4001, 'server-shutdown');
    }
    this.clients.clear();
  }

  private onMessage(socket: WebSocket, raw: string): void {
    const meta = this.clients.get(socket);
    if (!meta) return;
    let parsed: {
      type?: string;
      text?: string;
      deviceId?: string;
      windowName?: string;
      payload?: CastSignalPayload;
    };
    try {
      parsed = JSON.parse(raw) as typeof parsed;
    } catch {
      this.send(socket, { type: 'error', code: 'BAD_JSON', message: 'Invalid WebSocket payload.' });
      return;
    }

    if (parsed.type === 'ping') {
      this.send(socket, { type: 'pong', t: Date.now() });
      return;
    }

    if (parsed.type === 'cast:start' || parsed.type === 'cast:signal' || parsed.type === 'cast:stop') {
      this.handleCastMessage(socket, meta, parsed);
      return;
    }

    if (parsed.type === 'clipboard:set') {
      this.emitClipboard(meta, typeof parsed.text === 'string' ? parsed.text : '');
      return;
    }

    this.send(socket, { type: 'error', code: 'UNKNOWN_TYPE', message: 'Unknown message type.' });
  }

  clipboardHandler:
    | ((meta: ClientMeta, text: string) => void)
    | null = null;

  private handleCastMessage(
    socket: WebSocket,
    meta: ClientMeta,
    parsed: { type?: string; deviceId?: string; windowName?: string; payload?: CastSignalPayload }
  ): void {
    if (!this.castEnabled) {
      this.send(socket, { type: 'error', code: 'CAST_DISABLED', message: 'Window casting is disabled.' });
      return;
    }

    if (parsed.type === 'cast:start') {
      if (meta.role !== 'desktop' || !parsed.deviceId || !parsed.windowName) {
        this.send(socket, { type: 'error', code: 'CAST_START_INVALID', message: 'Only the desktop host can start a cast.' });
        return;
      }
      this.castTargetDeviceId = parsed.deviceId;
      this.castWindowName = parsed.windowName;
      const device = this.sessions.listDevices().find((item) => item.deviceId === parsed.deviceId);
      this.broadcastAll({
        type: 'cast:state',
        active: true,
        windowName: parsed.windowName,
        deviceName: device?.deviceName
      });
      this.castAuditHandler?.('CAST_START', parsed.windowName, parsed.deviceId);
      return;
    }

    if (parsed.type === 'cast:stop') {
      this.stopCast();
      return;
    }

    if (!parsed.payload) {
      this.send(socket, { type: 'error', code: 'CAST_SIGNAL_INVALID', message: 'Missing cast payload.' });
      return;
    }

    if (meta.role === 'desktop') {
      const deviceId = parsed.payload.deviceId ?? this.castTargetDeviceId;
      if (!deviceId) {
        this.send(socket, { type: 'error', code: 'CAST_NO_TARGET', message: 'No cast target is selected.' });
        return;
      }
      this.sendToDevice(deviceId, { type: 'cast:signal', payload: parsed.payload });
      return;
    }

    if (!meta.deviceId || meta.deviceId !== this.castTargetDeviceId) {
      this.send(socket, { type: 'error', code: 'CAST_NOT_TARGET', message: 'This device is not the active cast target.' });
      return;
    }
    this.broadcastDesktop({
      type: 'cast:signal',
      payload: { ...parsed.payload, deviceId: meta.deviceId }
    });
  }

  stopCast(): void {
    if (!this.castTargetDeviceId && !this.castWindowName) {
      this.broadcastAll({ type: 'cast:state', active: false });
      return;
    }
    const windowName = this.castWindowName;
    const deviceId = this.castTargetDeviceId;
    this.castTargetDeviceId = null;
    this.castWindowName = null;
    this.broadcastAll({ type: 'cast:state', active: false });
    this.castAuditHandler?.('CAST_STOP', windowName, deviceId);
  }

  private sendToDevice(deviceId: string, message: ServerWsMessage): void {
    for (const [socket, meta] of this.clients) {
      if (meta.deviceId === deviceId) {
        this.send(socket, message);
      }
    }
  }

  private emitClipboard(meta: ClientMeta, text: string): void {
    this.clipboardHandler?.(meta, text);
  }

  private send(socket: WebSocket, message: ServerWsMessage): void {
    if (socket.readyState === socket.OPEN) {
      socket.send(JSON.stringify(message));
    }
  }

  private closeSession(sessionId: string): void {
    for (const [socket, meta] of this.clients) {
      if (meta.sessionId === sessionId) {
        socket.close(4000, 'session-revoked');
        this.clients.delete(socket);
      }
    }
  }
}

function readCookie(header: string, name: string): string | undefined {
  const parts = header.split(';');
  for (const part of parts) {
    const [key, ...rest] = part.trim().split('=');
    if (key === name) {
      return decodeURIComponent(rest.join('='));
    }
  }
  return undefined;
}
