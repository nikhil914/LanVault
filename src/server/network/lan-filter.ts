import type { FastifyReply, FastifyRequest } from 'fastify';
import { LanBindError } from '../../shared/errors.js';
import type { NetworkPolicy } from './policy.js';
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

export function createLanOnlyHook(policy: NetworkPolicy) {
  return async function lanOnlyHook(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    const raw = request.raw.socket.remoteAddress;
    if (!policy.isAllowedRemote(raw)) {
      await reply.code(403).send({ error: { code: 'LAN_ONLY', message: 'Connections are accepted only from the local network.' } });
      return;
    }
    if (!policy.isAllowedHost(request.headers.host)) {
      await reply.code(421).send({ error: { code: 'BAD_HOST', message: 'Unknown host name.' } });
      return;
    }
    request.lanRemoteIp = normalizeRemoteAddress(raw).normalized;
  };
}

declare module 'fastify' {
  interface FastifyRequest {
    lanRemoteIp: string;
  }
}
