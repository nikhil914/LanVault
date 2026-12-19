import type { FastifyReply, FastifyRequest } from 'fastify';
import { DESKTOP_TOKEN_HEADER, SESSION_COOKIE_NAME } from '../../shared/constants.js';
import { AuthError } from '../../shared/errors.js';
import type { SessionRecord } from '../../shared/types.js';
import { isLoopbackAddress } from '../network/private-ip.js';
import type { SessionManager } from '../security/sessions.js';
import { safeEqual } from '../security/tokens.js';

declare module 'fastify' {
  interface FastifyRequest {
    lanSession?: SessionRecord;
    isDesktop?: boolean;
  }
}

export function createMobileAuth(sessions: SessionManager) {
  return async function mobileAuth(request: FastifyRequest, _reply: FastifyReply): Promise<void> {
    const sessionId = request.cookies?.[SESSION_COOKIE_NAME];
    const session = sessions.touch(typeof sessionId === 'string' ? sessionId : '', request.lanRemoteIp);
    request.lanSession = session;
  };
}

export function createDesktopAuth(getToken: () => string) {
  return async function desktopAuth(request: FastifyRequest, _reply: FastifyReply): Promise<void> {
    if (!isLoopbackAddress(request.raw.socket.remoteAddress)) {
      throw new AuthError('Desktop APIs are available only on loopback.', 403);
    }
    const header = request.headers[DESKTOP_TOKEN_HEADER];
    const token = Array.isArray(header) ? header[0] : header;
    if (!token || !safeEqual(token, getToken())) {
      throw new AuthError('Desktop token is missing or invalid.', 403);
    }
    request.isDesktop = true;
  };
}

export function sessionCookieOptions(tlsEnabled: boolean): {
  path: string;
  httpOnly: true;
  sameSite: 'strict';
  secure: boolean;
} {
  return {
    path: '/',
    httpOnly: true,
    sameSite: 'strict',
    secure: tlsEnabled
  };
}
