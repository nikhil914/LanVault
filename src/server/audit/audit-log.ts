import { EventEmitter } from 'node:events';
import path from 'node:path';
import type { AuditAction, AuditEvent } from '../../shared/types.js';
import { randomUuid } from '../security/tokens.js';
import { ensureDir, readJsonFile, writeJsonAtomic } from '../store/persist.js';

export interface AuditQuery {
  search?: string;
  action?: AuditAction;
  limit?: number;
}

export class AuditLog extends EventEmitter {
  private readonly filePath: string;
  private events: AuditEvent[];
  private flushTimer: NodeJS.Timeout | null = null;

  constructor(dataDir: string) {
    super();
    ensureDir(dataDir);
    this.filePath = path.join(dataDir, 'audit-log.json');
    this.events = readJsonFile<AuditEvent[]>(this.filePath, []);
  }

  record(input: Omit<AuditEvent, 'id' | 'timestamp'> & { timestamp?: number }): AuditEvent {
    const event: AuditEvent = {
      id: randomUuid(),
      timestamp: input.timestamp ?? Date.now(),
      action: input.action,
      deviceId: input.deviceId,
      deviceName: input.deviceName,
      remoteIp: input.remoteIp,
      shareId: input.shareId,
      target: input.target,
      detail: input.detail
    };
    this.events.push(event);
    if (this.events.length > 10_000) {
      this.events = this.events.slice(-8_000);
    }
    this.scheduleFlush();
    this.emit('event', event);
    return event;
  }

  flush(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    writeJsonAtomic(this.filePath, this.events);
  }

  private scheduleFlush(): void {
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      writeJsonAtomic(this.filePath, this.events);
    }, 200);
    this.flushTimer.unref();
  }

  query(query: AuditQuery = {}): AuditEvent[] {
    const limit = Math.min(Math.max(query.limit ?? 200, 1), 1000);
    const search = query.search?.trim().toLowerCase();
    let rows = this.events;
    if (query.action) {
      rows = rows.filter((event) => event.action === query.action);
    }
    if (search) {
      rows = rows.filter((event) => {
        const haystack = [
          event.action,
          event.deviceName,
          event.remoteIp,
          event.shareId,
          event.target,
          event.detail
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        return haystack.includes(search);
      });
    }
    return rows.slice(-limit).reverse();
  }

  clear(): void {
    this.events = [];
    this.flush();
  }
}
