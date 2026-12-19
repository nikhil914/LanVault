import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import cookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import QRCode from 'qrcode';
import {
  APP_NAME,
  APP_VERSION,
  DEFAULT_CHUNK_SIZE_BYTES,
  MAX_CHUNK_SIZE_BYTES,
  MAX_JSON_BODY_BYTES,
  PAIRING_LONG_POLL_MS,
  SESSION_COOKIE_NAME
} from '../shared/constants.js';
import { AuthError, LanVaultError, NotFoundError } from '../shared/errors.js';
import type { ConflictMode, ServerSettings } from '../shared/types.js';
import { AuditLog } from './audit/audit-log.js';
import { ClipboardStore } from './clipboard/clipboard-store.js';
import { defaultSettings, resolveServerOptions, type LanVaultServerOptions } from './config.js';
import { buildFirewallPlan } from './firewall.js';
import { createDesktopAuth, createMobileAuth, sessionCookieOptions } from './middleware/auth.js';
import { createLanOnlyHook } from './network/lan-filter.js';
import { createNetworkPolicy } from './network/policy.js';
import { assertBindableLanAddress, listLocalIpv4Adapters } from './network/adapters.js';
import { isLoopbackAddress } from './network/private-ip.js';
import { renderCertPage } from './cert-page.js';
import { renderPairPage } from './pair-page.js';
import { safeResolvePath, sanitizeFileName, toPosixRelative } from './security/safe-resolve-path.js';
import { SessionManager } from './security/sessions.js';
import { loadOrCreateTlsMaterial, type TlsMaterial } from './security/tls.js';
import { generateDesktopToken, randomId } from './security/tokens.js';
import { listShareDirectory } from './shares/listing.js';
import {
  assertDeleteRename,
  assertDownload,
  assertList,
  assertMkdir,
  assertUpload,
  canList,
  toPublicShare
} from './shares/permissions.js';
import { ShareRegistry } from './shares/share-registry.js';
import { ensureDir } from './store/persist.js';
import { ChunkedUploadManager } from './transfer/chunked-upload.js';
import { streamFileWithRange } from './transfer/range-download.js';
import { streamFolderZip } from './transfer/zip-stream.js';
import { resolveDesktopUiRoot, resolveMobileUiRoot } from './ui-roots.js';
import { WebSocketHub } from './websocket/hub.js';

export interface LanVaultRuntime {
  app: FastifyInstance;
  settings: ServerSettings;
  desktopToken: string;
  sessions: SessionManager;
  shares: ShareRegistry;
  audit: AuditLog;
  uploads: ChunkedUploadManager;
  clipboard: ClipboardStore;
  hub: WebSocketHub;
  /** Emits 'settings' with the new values when the console changes them. */
  events: EventEmitter;
  tls: TlsMaterial | null;
  dataDir: string;
  pairingUrl: () => string;
  start: () => Promise<void>;
  stop: () => Promise<void>;
  panic: () => Promise<void>;
}

function appCsp(scriptNonce?: string): string {
  const scriptSrc = scriptNonce ? `'self' 'nonce-${scriptNonce}'` : "'self'";
  return `default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; script-src ${scriptSrc}; connect-src 'self' ws: wss:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`;
}

function applySecurityHeaders(reply: FastifyReply, tlsEnabled: boolean): void {
  reply.header('X-Content-Type-Options', 'nosniff');
  reply.header('X-Frame-Options', 'DENY');
  reply.header('Referrer-Policy', 'no-referrer');
  reply.header('X-DNS-Prefetch-Control', 'off');
  reply.header('Cross-Origin-Opener-Policy', 'same-origin');
  reply.header('Cross-Origin-Resource-Policy', 'same-origin');
  reply.header('Content-Security-Policy', appCsp());
  reply.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), screen-wake-lock=(self)');
  if (tlsEnabled) {
    reply.header('Strict-Transport-Security', 'max-age=15552000');
  }
}

function requireSession(request: FastifyRequest) {
  if (!request.lanSession) {
    throw new AuthError('Authentication required.');
  }
  return request.lanSession;
}

export async function createLanVaultServer(options: LanVaultServerOptions = {}): Promise<LanVaultRuntime> {
  const resolved = resolveServerOptions(options);
  ensureDir(resolved.dataDir);

  const settings = defaultSettings(resolved);
  const desktopToken = resolved.desktopToken ?? generateDesktopToken();
  const sessions = new SessionManager(settings.idleTimeoutMs, path.join(resolved.dataDir, 'sessions.json'));
  const shares = new ShareRegistry(resolved.dataDir);
  const audit = new AuditLog(resolved.dataDir);
  const uploads = new ChunkedUploadManager(resolved.dataDir);
  uploads.setShareLookup((shareId) => {
    try {
      return shares.get(shareId);
    } catch {
      return null;
    }
  });
  const clipboard = new ClipboardStore(resolved.dataDir);
  const hub = new WebSocketHub(sessions, desktopToken);
  let networkPolicy = createNetworkPolicy(settings.bindAddress);
  hub.setNetworkPolicy(networkPolicy);
  const lanOnlyHook = createLanOnlyHook({
    isAllowedRemote: (raw) => networkPolicy.isAllowedRemote(raw),
    isAllowedHost: (host) => networkPolicy.isAllowedHost(host),
    isAllowedOrigin: (origin) => networkPolicy.isAllowedOrigin(origin)
  });
  hub.setCastEnabled(settings.windowCastEnabled);
  const events = new EventEmitter();

  let tls: TlsMaterial | null = null;
  if (settings.tlsEnabled) {
    tls = await loadOrCreateTlsMaterial(resolved.dataDir, [settings.bindAddress, '127.0.0.1', 'localhost']);
  }

  const app = Fastify({
    logger: resolved.logger,
    bodyLimit: MAX_JSON_BODY_BYTES,
    trustProxy: false,
    ...(tls ? { https: { key: tls.key, cert: tls.cert } } : {})
  });

  await app.register(cookie);

  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_request, body, done) => {
    const raw = typeof body === 'string' ? body : '';
    if (!raw.trim()) {
      done(null, {});
      return;
    }
    try {
      done(null, JSON.parse(raw) as unknown);
    } catch (error) {
      done(error as Error, undefined);
    }
  });

  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: MAX_CHUNK_SIZE_BYTES }, (_request, body, done) => {
    done(null, body);
  });

  app.addHook('onRequest', async (request, reply) => {
    applySecurityHeaders(reply, settings.tlsEnabled);
    const origin = request.headers.origin;
    if (
      origin &&
      isLoopbackAddress(request.raw.socket.remoteAddress) &&
      /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(origin)
    ) {
      reply.header('Access-Control-Allow-Origin', origin);
      reply.header('Vary', 'Origin');
      reply.header('Access-Control-Allow-Headers', 'content-type, x-lanvault-desktop-token, x-chunk-sha256, range');
      reply.header('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
    }
    await lanOnlyHook(request, reply);
    if (reply.sent) {
      return;
    }
    if (request.method === 'OPTIONS') {
      await reply.code(204).send();
    }
  });

  app.setNotFoundHandler(async (request, reply) => {
    if (request.url.startsWith('/api') || request.url.startsWith('/ws')) {
      await reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Not found.' } });
      return;
    }
    if (request.url.startsWith('/desktop') && desktopRoot && fs.existsSync(path.join(desktopRoot, 'index.html'))) {
      return reply.sendFile('index.html', desktopRoot);
    }
    return sendMobileApp(reply);
  });

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof LanVaultError) {
      void reply.code(error.statusCode).send({ error: { code: error.code, message: error.message } });
      return;
    }
    const err = error as { statusCode?: number; message?: string };
    const status = typeof err.statusCode === 'number' ? err.statusCode : 500;
    const message = status >= 500 ? 'Internal server error.' : (err.message ?? 'Request failed.');
    void reply.code(status).send({ error: { code: 'REQUEST_FAILED', message } });
  });

  const allSockets = new Set<Duplex>();
  const sessionSockets = new Map<string, Set<Duplex>>();
  const baseMobileAuth = createMobileAuth(sessions);
  const mobileAuth = async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    await baseMobileAuth(request, reply);
    const sessionId = request.lanSession?.sessionId;
    const socket = request.raw.socket;
    if (!sessionId || !socket) return;
    let set = sessionSockets.get(sessionId);
    if (!set) {
      set = new Set();
      sessionSockets.set(sessionId, set);
    }
    if (!set.has(socket)) {
      set.add(socket);
      socket.once('close', () => set?.delete(socket));
    }
  };
  sessions.on('revoked', (session: { sessionId: string }, reason: string) => {
    const set = sessionSockets.get(session.sessionId);
    sessionSockets.delete(session.sessionId);
    uploads.abortAllForSession(session.sessionId);
    if (!set || reason === 'logout') return;
    // Cut transfers that are still streaming for a revoked device.
    for (const socket of set) socket.destroy();
  });

  const desktopAuth = createDesktopAuth(() => desktopToken);

  const pairingUrl = (): string => {
    const secrets = sessions.getPairingSecrets();
    const scheme = settings.tlsEnabled ? 'https' : 'http';
    return `${scheme}://${settings.bindAddress}:${settings.port}/pair?t=${encodeURIComponent(secrets.token)}`;
  };

  app.get('/api/health', async () => ({
    ok: true,
    name: APP_NAME,
    version: APP_VERSION,
    tlsEnabled: settings.tlsEnabled
  }));

  const mobileRoot = resolveMobileUiRoot();
  const desktopRoot = resolveDesktopUiRoot();

  const sendMobileApp = async (reply: FastifyReply) => {
    if (mobileRoot && fs.existsSync(path.join(mobileRoot, 'index.html'))) {
      return reply.sendFile('index.html', mobileRoot);
    }
    const nonce = randomId(16);
    reply.header('Content-Security-Policy', appCsp(nonce));
    reply.type('text/html; charset=utf-8');
    return renderPairPage(nonce);
  };

  app.get('/pair', async (_request, reply) => sendMobileApp(reply));
  app.get('/', async (_request, reply) => sendMobileApp(reply));

  if (mobileRoot) {
    await app.register(fastifyStatic, {
      root: mobileRoot,
      prefix: '/',
      decorateReply: true,
      wildcard: true,
      index: false
    });
  }

  if (desktopRoot) {
    await app.register(fastifyStatic, {
      root: desktopRoot,
      prefix: '/desktop/',
      decorateReply: !mobileRoot,
      wildcard: true,
      index: ['index.html']
    });
  }

  if (tls) {
    const material = tls;
    app.get('/cert', async (_request, reply) => {
      reply.type('text/html; charset=utf-8');
      return renderCertPage(material.fingerprint);
    });
    app.get('/api/cert', async (_request, reply) => {
      reply.header('Content-Type', 'application/x-x509-ca-cert');
      reply.header('Content-Disposition', 'attachment; filename="lanvault.crt"');
      return material.cert;
    });
  }

  app.get('/api/pair/info', async () => {
    const secrets = sessions.getPairingSecrets();
    return {
      pairingOpen: sessions.isPairingOpen(),
      tlsEnabled: settings.tlsEnabled,
      pinRequired: true,
      expiresAt: secrets.expiresAt
    };
  });

  app.post('/api/pair/request', async (request) => {
    const body = (request.body ?? {}) as { token?: string; pin?: string; deviceName?: string };
    const pending = sessions.createPairingRequest({
      token: body.token,
      pin: body.pin,
      deviceName: body.deviceName ?? 'Phone',
      userAgent: String(request.headers['user-agent'] ?? 'unknown'),
      remoteIp: request.lanRemoteIp
    });

    audit.record({
      action: 'PAIR',
      deviceId: null,
      deviceName: pending.deviceName,
      remoteIp: pending.remoteIp,
      shareId: null,
      target: null,
      detail: 'pairing-requested'
    });

    if (settings.autoApproveLoopback && isLoopbackAddress(request.lanRemoteIp)) {
      sessions.approve(pending.requestId);
    }

    return {
      requestId: pending.requestId,
      status: 'pending',
      expiresAt: pending.expiresAt
    };
  });

  app.get('/api/pair/status/:requestId', async (request, reply) => {
    const { requestId } = request.params as { requestId: string };
    const query = request.query as { wait?: string };
    let pending = sessions.getRequest(requestId);
    if (pending.remoteIp !== request.lanRemoteIp) {
      throw new AuthError('Pairing request IP mismatch.', 403);
    }
    if (query.wait === '1' && pending.status === 'pending') {
      pending = await sessions.waitForResolution(requestId, PAIRING_LONG_POLL_MS);
    }
    if (pending.status === 'approved') {
      const { token } = sessions.consumeApprovedSession(requestId, request.lanRemoteIp);
      reply.setCookie(SESSION_COOKIE_NAME, token, sessionCookieOptions(settings.tlsEnabled));
    }
    return {
      requestId: pending.requestId,
      status: pending.status === 'disconnected' ? 'denied' : pending.status,
      deviceName: pending.deviceName
    };
  });

  app.get('/api/session/me', { preHandler: mobileAuth }, async (request) => {
    const session = requireSession(request);
    return {
      deviceId: session.deviceId,
      deviceName: session.deviceName,
      remoteIp: session.remoteIp
    };
  });

  app.post('/api/session/logout', { preHandler: mobileAuth }, async (request, reply) => {
    const session = requireSession(request);
    sessions.logout(session.sessionId);
    reply.clearCookie(SESSION_COOKIE_NAME, { path: '/' });
    return { ok: true };
  });

  app.get('/api/shares', { preHandler: mobileAuth }, async () => shares.list().filter((share) => share.available).map(toPublicShare));

  app.get('/api/shares/:shareId/list', { preHandler: mobileAuth }, async (request) => {
    const session = requireSession(request);
    const { shareId } = request.params as { shareId: string };
    const query = request.query as { path?: string; offset?: string; limit?: string };
    const share = shares.get(shareId);
    assertList(share);
    const relativePath = query.path ?? '';
    const all = await listShareDirectory(share, relativePath);
    const offset = Math.max(0, Number.parseInt(query.offset ?? '0', 10) || 0);
    const limit = query.limit ? Math.min(Math.max(1, Number.parseInt(query.limit, 10) || 1), 5000) : all.length;
    const entries = all.slice(offset, offset + limit);
    if (offset === 0) {
      audit.record({
        action: 'VIEW',
        deviceId: session.deviceId,
        deviceName: session.deviceName,
        remoteIp: session.remoteIp,
        shareId,
        target: relativePath || '/',
        detail: 'list'
      });
    }
    return { share: toPublicShare(share), path: relativePath, entries, total: all.length, offset };
  });

  const sendShareFile = async (request: FastifyRequest, reply: FastifyReply, asAttachment: boolean) => {
    const session = requireSession(request);
    const { shareId } = request.params as { shareId: string };
    const query = request.query as { path?: string };
    const share = shares.get(shareId);
    assertDownload(share);
    const relativePath = query.path ?? '';
    const absolute = safeResolvePath(share, relativePath, { mustExist: true });
    const stat = fs.statSync(absolute);
    if (!stat.isFile()) {
      throw new LanVaultError('Path is not a file.', 400, 'NOT_A_FILE');
    }
    // Media players fetch a file in many range requests; log the first one only.
    const range = request.headers.range;
    const firstRequest = !range || /^bytes=0-/.test(range.trim());
    if (firstRequest) {
      audit.record({
        action: asAttachment ? 'DOWNLOAD' : 'VIEW',
        deviceId: session.deviceId,
        deviceName: session.deviceName,
        remoteIp: session.remoteIp,
        shareId,
        target: relativePath,
        detail: asAttachment ? 'download' : 'stream'
      });
    }
    await streamFileWithRange(request, reply, {
      absolutePath: absolute,
      downloadName: path.basename(absolute),
      asAttachment
    });
  };

  app.get('/api/shares/:shareId/file', { preHandler: mobileAuth }, async (request, reply) => {
    await sendShareFile(request, reply, false);
  });
  app.get('/api/shares/:shareId/preview', { preHandler: mobileAuth }, async (request, reply) => {
    await sendShareFile(request, reply, false);
  });
  app.get('/api/shares/:shareId/download', { preHandler: mobileAuth }, async (request, reply) => {
    await sendShareFile(request, reply, true);
  });

  app.get('/api/shares/:shareId/zip', { preHandler: mobileAuth }, async (request, reply) => {
    const session = requireSession(request);
    const { shareId } = request.params as { shareId: string };
    const query = request.query as { path?: string };
    const share = shares.get(shareId);
    assertDownload(share);
    const relativePath = query.path ?? '';
    audit.record({
      action: 'DOWNLOAD',
      deviceId: session.deviceId,
      deviceName: session.deviceName,
      remoteIp: session.remoteIp,
      shareId,
      target: relativePath || '/',
      detail: 'zip'
    });
    await streamFolderZip(reply, share, relativePath);
  });

  app.post('/api/shares/:shareId/mkdir', { preHandler: mobileAuth }, async (request) => {
    const session = requireSession(request);
    const { shareId } = request.params as { shareId: string };
    const body = (request.body ?? {}) as { path?: string; name?: string };
    const share = shares.get(shareId);
    assertMkdir(share);
    const name = sanitizeFileName(body.name ?? '');
    const parentRel = body.path ?? '';
    const parentAbs = safeResolvePath(share, parentRel, { mustExist: true });
    const targetRel = parentRel ? `${parentRel.replace(/\\/g, '/')}/${name}` : name;
    const targetAbs = safeResolvePath(share, targetRel, { forCreate: true });
    if (fs.existsSync(targetAbs)) {
      throw new LanVaultError('Folder already exists.', 409, 'EXISTS');
    }
    fs.mkdirSync(targetAbs);
    audit.record({
      action: 'MKDIR',
      deviceId: session.deviceId,
      deviceName: session.deviceName,
      remoteIp: session.remoteIp,
      shareId,
      target: targetRel,
      detail: null
    });
    return { ok: true, path: toPosixRelative(share.canonicalRoot, targetAbs) };
  });

  app.post('/api/shares/:shareId/rename', { preHandler: mobileAuth }, async (request) => {
    const session = requireSession(request);
    const { shareId } = request.params as { shareId: string };
    const body = (request.body ?? {}) as { path?: string; newName?: string };
    const share = shares.get(shareId);
    assertDeleteRename(share);
    const currentAbs = safeResolvePath(share, body.path ?? '', { mustExist: true, disallowRoot: true });
    const newName = sanitizeFileName(body.newName ?? '');
    const parentRel = toPosixRelative(share.canonicalRoot, path.dirname(currentAbs));
    const nextRel = parentRel ? `${parentRel}/${newName}` : newName;
    const nextAbs = safeResolvePath(share, nextRel, { forCreate: true });
    if (fs.existsSync(nextAbs)) {
      throw new LanVaultError('Target name already exists.', 409, 'EXISTS');
    }
    fs.renameSync(currentAbs, nextAbs);
    audit.record({
      action: 'RENAME',
      deviceId: session.deviceId,
      deviceName: session.deviceName,
      remoteIp: session.remoteIp,
      shareId,
      target: `${body.path} -> ${nextRel}`,
      detail: null
    });
    return { ok: true, path: nextRel };
  });

  app.delete('/api/shares/:shareId/entry', { preHandler: mobileAuth }, async (request) => {
    const session = requireSession(request);
    const { shareId } = request.params as { shareId: string };
    const query = request.query as { path?: string };
    const share = shares.get(shareId);
    assertDeleteRename(share);
    const relativePath = query.path ?? '';
    const absolute = safeResolvePath(share, relativePath, { mustExist: true, disallowRoot: true });
    await fsp.rm(absolute, { recursive: true, force: false });
    audit.record({
      action: 'DELETE',
      deviceId: session.deviceId,
      deviceName: session.deviceName,
      remoteIp: session.remoteIp,
      shareId,
      target: relativePath,
      detail: null
    });
    return { ok: true };
  });

  app.post('/api/uploads/init', { preHandler: mobileAuth }, async (request) => {
    const session = requireSession(request);
    const body = (request.body ?? {}) as {
      shareId?: string;
      relativeDir?: string;
      fileName?: string;
      size?: number;
      sha256?: string;
      conflictMode?: ConflictMode;
      resumeUploadId?: string;
    };
    const share = shares.get(body.shareId ?? '');
    assertUpload(share);
    const upload = uploads.init({
      share,
      session,
      relativeDir: body.relativeDir ?? '',
      fileName: body.fileName ?? '',
      size: Number(body.size ?? -1),
      sha256: body.sha256,
      conflictMode: body.conflictMode ?? 'keep-both',
      resumeUploadId: body.resumeUploadId
    });
    return {
      uploadId: upload.uploadId,
      chunkSize: upload.chunkSize || DEFAULT_CHUNK_SIZE_BYTES,
      totalChunks: upload.totalChunks,
      receivedChunks: upload.receivedChunks,
      storedName: canList(share) ? upload.storedName : upload.originalName,
      status: upload.status === 'skipped' ? 'skipped' : 'active'
    };
  });

  app.get('/api/uploads/:uploadId', { preHandler: mobileAuth }, async (request) => {
    const session = requireSession(request);
    const { uploadId } = request.params as { uploadId: string };
    const upload = uploads.get(uploadId, session.sessionId);
    return {
      uploadId: upload.uploadId,
      chunkSize: upload.chunkSize,
      totalChunks: upload.totalChunks,
      receivedChunks: upload.receivedChunks,
      storedName: upload.originalName,
      status: upload.status
    };
  });

  app.put('/api/uploads/:uploadId/chunks/:index', { preHandler: mobileAuth, bodyLimit: MAX_CHUNK_SIZE_BYTES }, async (request) => {
    const session = requireSession(request);
    const { uploadId, index } = request.params as { uploadId: string; index: string };
    const checksum = String(request.headers['x-chunk-sha256'] ?? '');
    const body = request.body;
    if (!Buffer.isBuffer(body)) {
      throw new LanVaultError('Chunk body must be application/octet-stream.', 415, 'UNSUPPORTED_MEDIA');
    }
    const upload = await uploads.writeChunk({
      uploadId,
      sessionId: session.sessionId,
      index: Number(index),
      expectedSha256: checksum,
      body
    });
    return {
      uploadId: upload.uploadId,
      receivedChunks: upload.receivedChunks
    };
  });

  app.post('/api/uploads/:uploadId/complete', { preHandler: mobileAuth }, async (request) => {
    const session = requireSession(request);
    const { uploadId } = request.params as { uploadId: string };
    const upload = uploads.get(uploadId, session.sessionId);
    const share = shares.get(upload.shareId);
    assertUpload(share);
    const result = await uploads.complete({ upload, share });
    audit.record({
      action: 'UPLOAD',
      deviceId: session.deviceId,
      deviceName: session.deviceName,
      remoteIp: session.remoteIp,
      shareId: share.shareId,
      target: upload.relativeDir ? `${upload.relativeDir}/${result.storedName}` : result.storedName,
      detail: upload.status
    });
    return { ok: true, storedName: canList(share) ? result.storedName : upload.originalName, status: upload.status };
  });

  app.delete('/api/uploads/:uploadId', { preHandler: mobileAuth }, async (request) => {
    const session = requireSession(request);
    const { uploadId } = request.params as { uploadId: string };
    await uploads.abort(uploadId, session.sessionId);
    return { ok: true };
  });

  app.get('/api/clipboard', { preHandler: mobileAuth }, async () => clipboard.getClipboard());
  app.post('/api/clipboard', { preHandler: mobileAuth }, async (request) => {
    const session = requireSession(request);
    const body = (request.body ?? {}) as { text?: string };
    const state = clipboard.setClipboard({
      text: body.text ?? '',
      source: 'mobile',
      deviceId: session.deviceId,
      deviceName: session.deviceName
    });
    audit.record({
      action: 'CLIPBOARD',
      deviceId: session.deviceId,
      deviceName: session.deviceName,
      remoteIp: session.remoteIp,
      shareId: null,
      target: null,
      detail: 'mobile-set'
    });
    hub.broadcastAll({
      type: 'clipboard:updated',
      text: state.text,
      updatedAt: state.updatedAt,
      source: state.source,
      deviceName: state.deviceName
    });
    return state;
  });

  app.get('/api/notes', { preHandler: mobileAuth }, async () => clipboard.listNotes());
  app.post('/api/notes', { preHandler: mobileAuth }, async (request) => {
    const session = requireSession(request);
    const body = (request.body ?? {}) as { text?: string };
    return clipboard.addNote({
      text: body.text ?? '',
      source: 'mobile',
      deviceName: session.deviceName
    });
  });
  app.delete('/api/notes/:id', { preHandler: mobileAuth }, async (request) => {
    const { id } = request.params as { id: string };
    if (!clipboard.deleteNote(id)) {
      throw new NotFoundError('Note not found.');
    }
    return { ok: true };
  });

  app.get('/api/desktop/state', { preHandler: desktopAuth }, async () => {
    const secrets = sessions.getPairingSecrets();
    return {
      settings,
      pairing: {
        pin: secrets.pin,
        token: secrets.token,
        expiresAt: secrets.expiresAt,
        url: pairingUrl(),
        open: sessions.isPairingOpen()
      },
      shares: shares.list().map((share) => ({
        shareId: share.shareId,
        displayName: share.displayName,
        permission: share.permission,
        allowDeleteRename: share.allowDeleteRename,
        expiresAt: share.expiresAt,
        temporary: share.temporary,
        available: share.available,
        canonicalRoot: share.canonicalRoot
      })),
      devices: sessions.listDevices(),
      pending: sessions.listPendingRequests(),
      tlsFingerprint: tls?.fingerprint ?? null,
      adapters: listLocalIpv4Adapters({ includeLoopback: true })
    };
  });

  app.get('/api/desktop/adapters', { preHandler: desktopAuth }, async () => ({
    adapters: listLocalIpv4Adapters({ includeLoopback: true })
  }));

  app.get('/api/desktop/qr', { preHandler: desktopAuth }, async () => {
    const url = pairingUrl();
    const dataUrl = await QRCode.toDataURL(url, { margin: 1, width: 320 });
    return { url, dataUrl, pin: sessions.getPairingSecrets().pin, expiresAt: sessions.getPairingSecrets().expiresAt };
  });

  app.post('/api/desktop/pair/rotate', { preHandler: desktopAuth }, async () => {
    const secrets = sessions.rotatePairing();
    return { ...secrets, url: pairingUrl() };
  });

  app.post('/api/desktop/pair/approve', { preHandler: desktopAuth }, async (request) => {
    const body = (request.body ?? {}) as { requestId?: string };
    const session = sessions.approve(body.requestId ?? '');
    audit.record({
      action: 'PAIR',
      deviceId: session.deviceId,
      deviceName: session.deviceName,
      remoteIp: session.remoteIp,
      shareId: null,
      target: null,
      detail: 'approved'
    });
    return { ok: true, deviceId: session.deviceId };
  });

  app.post('/api/desktop/pair/deny', { preHandler: desktopAuth }, async (request) => {
    const body = (request.body ?? {}) as { requestId?: string };
    sessions.deny(body.requestId ?? '');
    return { ok: true };
  });

  app.post('/api/desktop/devices/:deviceId/disconnect', { preHandler: desktopAuth }, async (request) => {
    const { deviceId } = request.params as { deviceId: string };
    const session = sessions.disconnectDevice(deviceId);
    if (!session) {
      throw new NotFoundError('Device not found.');
    }
    audit.record({
      action: 'DISCONNECT',
      deviceId: session.deviceId,
      deviceName: session.deviceName,
      remoteIp: session.remoteIp,
      shareId: null,
      target: null,
      detail: 'desktop-disconnect'
    });
    return { ok: true };
  });

  app.post('/api/desktop/shares', { preHandler: desktopAuth }, async (request) => {
    const body = (request.body ?? {}) as {
      folderPath?: string;
      displayName?: string;
      permission?: 'read-only' | 'drop-box' | 'read-write';
      allowDeleteRename?: boolean;
      expiresInMinutes?: number | null;
    };
    const share = shares.add({
      folderPath: body.folderPath ?? '',
      displayName: body.displayName,
      permission: body.permission ?? 'read-only',
      allowDeleteRename: body.allowDeleteRename,
      expiresInMinutes: body.expiresInMinutes
    });
    hub.broadcastAll({ type: 'shares:updated' });
    return {
      shareId: share.shareId,
      displayName: share.displayName,
      permission: share.permission,
      allowDeleteRename: share.allowDeleteRename,
      expiresAt: share.expiresAt
    };
  });

  app.patch('/api/desktop/shares/:shareId', { preHandler: desktopAuth }, async (request) => {
    const { shareId } = request.params as { shareId: string };
    const body = (request.body ?? {}) as {
      displayName?: string;
      permission?: 'read-only' | 'drop-box' | 'read-write';
      allowDeleteRename?: boolean;
      expiresInMinutes?: number | null;
    };
    const share = shares.update(shareId, body);
    hub.broadcastAll({ type: 'shares:updated' });
    return toPublicShare(share);
  });

  app.delete('/api/desktop/shares/:shareId', { preHandler: desktopAuth }, async (request) => {
    const { shareId } = request.params as { shareId: string };
    shares.remove(shareId);
    hub.broadcastAll({ type: 'shares:updated' });
    return { ok: true };
  });

  app.get('/api/desktop/audit', { preHandler: desktopAuth }, async (request) => {
    const query = request.query as { search?: string; action?: string; limit?: string };
    return {
      events: audit.query({
        search: query.search,
        action: query.action as never,
        limit: query.limit ? Number(query.limit) : 200
      })
    };
  });

  app.post('/api/desktop/clipboard', { preHandler: desktopAuth }, async (request) => {
    const body = (request.body ?? {}) as { text?: string };
    const state = clipboard.setClipboard({
      text: body.text ?? '',
      source: 'desktop',
      deviceId: null,
      deviceName: 'Windows PC'
    });
    hub.broadcastAll({
      type: 'clipboard:updated',
      text: state.text,
      updatedAt: state.updatedAt,
      source: state.source,
      deviceName: state.deviceName
    });
    return state;
  });

  app.get('/api/desktop/notes', { preHandler: desktopAuth }, async () => clipboard.listNotes());
  app.post('/api/desktop/notes', { preHandler: desktopAuth }, async (request) => {
    const body = (request.body ?? {}) as { text?: string };
    return clipboard.addNote({
      text: body.text ?? '',
      source: 'desktop',
      deviceName: 'Windows PC'
    });
  });
  app.delete('/api/desktop/notes/:id', { preHandler: desktopAuth }, async (request) => {
    const { id } = request.params as { id: string };
    if (!clipboard.deleteNote(id)) {
      throw new NotFoundError('Note not found.');
    }
    return { ok: true };
  });

  app.get('/api/desktop/clipboard', { preHandler: desktopAuth }, async () => clipboard.getClipboard());

  app.get('/api/desktop/firewall', { preHandler: desktopAuth }, async () => buildFirewallPlan(settings.port));

  app.patch('/api/desktop/settings', { preHandler: desktopAuth }, async (request) => {
    const body = (request.body ?? {}) as {
      idleTimeoutMs?: number;
      windowCastEnabled?: boolean;
    };
    if (body.idleTimeoutMs !== undefined) {
      const ms = body.idleTimeoutMs;
      if (typeof ms !== 'number' || !Number.isInteger(ms) || ms < 60_000 || ms > 7 * 24 * 60 * 60_000) {
        throw new LanVaultError('Idle timeout must be between 1 minute and 7 days.', 400, 'BAD_SETTING');
      }
      settings.idleTimeoutMs = ms;
      sessions.setIdleTimeoutMs(ms);
    }
    if (typeof body.windowCastEnabled === 'boolean') {
      settings.windowCastEnabled = body.windowCastEnabled;
      hub.setCastEnabled(body.windowCastEnabled);
    }
    events.emit('settings', { ...settings });
    return settings;
  });

  app.post('/api/desktop/panic', { preHandler: desktopAuth }, async (_request, reply) => {
    sessions.panic();
    hub.stopCast();
    audit.record({
      action: 'PANIC',
      deviceId: null,
      deviceName: 'Windows PC',
      remoteIp: '127.0.0.1',
      shareId: null,
      target: null,
      detail: 'kill-switch'
    });
    reply.raw.once('finish', () => setImmediate(() => void stop()));
    return { ok: true };
  });

  hub.clipboardHandler = (meta, text) => {
    if (meta.role === 'desktop') {
      const state = clipboard.setClipboard({
        text,
        source: 'desktop',
        deviceId: null,
        deviceName: 'Windows PC'
      });
      hub.broadcastAll({
        type: 'clipboard:updated',
        text: state.text,
        updatedAt: state.updatedAt,
        source: state.source,
        deviceName: state.deviceName
      });
      return;
    }
    if (meta.sessionId) {
      const session = sessions.findById(meta.sessionId);
      if (!session) return;
      const state = clipboard.setClipboard({
        text,
        source: 'mobile',
        deviceId: session.deviceId,
        deviceName: session.deviceName
      });
      hub.broadcastAll({
        type: 'clipboard:updated',
        text: state.text,
        updatedAt: state.updatedAt,
        source: state.source,
        deviceName: state.deviceName
      });
    }
  };

  uploads.on('progress', (progress) => {
    const device = sessions.listDevices().find((item) => item.deviceId === progress.deviceId);
    const message = {
      type: 'transfer:progress' as const,
      progress: {
        ...progress,
        deviceName: device?.deviceName ?? progress.deviceName
      }
    };
    // File names stay between the PC and the phone that sent them.
    hub.broadcastDesktop(message);
    hub.sendToDevice(progress.deviceId, message);
  });
  shares.on('updated', () => hub.broadcastAll({ type: 'shares:updated' }));
  audit.on('event', (event) => {
    hub.broadcastDesktop({
      type: 'audit:event',
      event: {
        id: event.id,
        timestamp: event.timestamp,
        action: event.action,
        deviceName: event.deviceName,
        remoteIp: event.remoteIp,
        target: event.target
      }
    });
  });
  clipboard.on('notes', () => hub.broadcastAll({ type: 'notes:updated' }));
  hub.castAuditHandler = (action, windowName, deviceId) => {
    const device = deviceId ? sessions.listDevices().find((item) => item.deviceId === deviceId) : undefined;
    audit.record({
      action,
      deviceId: deviceId,
      deviceName: device?.deviceName ?? null,
      remoteIp: device?.remoteIp ?? null,
      shareId: null,
      target: windowName,
      detail: action === 'CAST_START' ? 'window-cast' : 'window-cast-stop'
    });
  };

  const lanServer = settings.tlsEnabled
    ? https.createServer({ key: tls!.key, cert: tls!.cert })
    : http.createServer();
  const loopServer = settings.tlsEnabled
    ? https.createServer({ key: tls!.key, cert: tls!.cert })
    : http.createServer();

  const attach = (server: http.Server | https.Server) => {
    server.on('connection', (socket: Duplex) => {
      allSockets.add(socket);
      socket.once('close', () => allSockets.delete(socket));
    });
    server.on('request', (req, res) => {
      app.routing(req, res);
    });
    server.on('upgrade', (req, socket, head) => {
      hub.handleUpgrade(req, socket, head);
    });
  };
  attach(lanServer);
  attach(loopServer);

  let started = false;

  const listen = (server: http.Server | https.Server, host: string, port: number) =>
    new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.keepAliveTimeout = 65_000;
      server.headersTimeout = 70_000;
      server.listen(port, host, () => {
        server.off('error', reject);
        resolve();
      });
    });

  const closeServer = (server: http.Server | https.Server) =>
    new Promise<void>((resolve) => {
      server.close(() => resolve());
    });

  const destroyAllSockets = () => {
    for (const socket of allSockets) socket.destroy();
    allSockets.clear();
  };

  async function start(): Promise<void> {
    if (started) return;
    assertBindableLanAddress(settings.bindAddress);
    networkPolicy = createNetworkPolicy(settings.bindAddress);
    hub.setNetworkPolicy(networkPolicy);
    await app.ready();
    await listen(lanServer, settings.bindAddress, settings.port);
    const bound = lanServer.address();
    if (bound && typeof bound === 'object') {
      settings.port = bound.port;
    }
    if (settings.bindAddress !== '127.0.0.1') {
      await listen(loopServer, '127.0.0.1', settings.port);
    }
    sessions.startSweeper();
    shares.startSweeper();
    uploads.startSweeper();
    started = true;
  }

  let closed = false;

  async function stop(): Promise<void> {
    if (closed) {
      return;
    }
    closed = true;
    hub.stopCast();
    hub.dispose();
    sessions.stopSweeper();
    shares.stopSweeper();
    uploads.stopSweeper();
    audit.flush();
    if (started) {
      const closing = [closeServer(lanServer)];
      if (settings.bindAddress !== '127.0.0.1') {
        closing.push(closeServer(loopServer));
      }
      destroyAllSockets();
      await Promise.all(closing);
      started = false;
    }
    await app.close();
  }

  async function panic(): Promise<void> {
    sessions.panic();
    hub.stopCast();
    audit.record({
      action: 'PANIC',
      deviceId: null,
      deviceName: 'Windows PC',
      remoteIp: '127.0.0.1',
      shareId: null,
      target: null,
      detail: 'kill-switch'
    });
    await stop();
  }

  return {
    app,
    settings,
    desktopToken,
    sessions,
    shares,
    audit,
    uploads,
    clipboard,
    hub,
    events,
    tls,
    dataDir: resolved.dataDir,
    pairingUrl,
    start,
    stop,
    panic
  };
}
