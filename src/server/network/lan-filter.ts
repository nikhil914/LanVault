import type { FastifyReply, FastifyRequest } from 'fastify';
import { LanBindError } from '../../shared/errors.js';
import { isAllowedLanAddress, normalizeRemoteAddress } from './private-ip.js';

export function readSocketRemoteAddress(request: FastifyRequest): string {
  const raw = request.raw.socket.remoteAddress ?? request.socket.remoteAddress ?? '';
  return normalizeRemoteAddress(raw).normalized || raw;
}

/**
 * Inspect the TCP socket remote address. Proxy headers are ignored on purpose:
 * X-Forwarded-For is attacker-controlled and must never grant LAN access.
 */
export function assertLanRemoteAddress(raw: string | undefined | null): string {
  const parsed = normalizeRemoteAddress(raw);
  if (!isAllowedLanAddress(raw)) {
    throw new LanBindError('Connections are accepted only from the local network.');
  }
  return parsed.normalized;
}

export async function lanOnlyHook(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  try {
    const remote = assertLanRemoteAddress(request.raw.socket.remoteAddress);
    request.lanRemoteIp = remote;
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Forbidden';
    await reply.code(403).send({
      error: {
        code: 'LAN_ONLY',
        message
      }
    });
  }
}

declare module 'fastify' {
  interface FastifyRequest {
    lanRemoteIp: string;
  }
}
