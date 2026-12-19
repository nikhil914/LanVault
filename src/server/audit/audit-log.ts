import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import type { AuditAction, AuditEvent } from '../../shared/types.js';
import { randomUuid } from '../security/tokens.js';
import { ensureDir, readJsonFile } from '../store/persist.js';

export interface AuditQuery {
  search?: string;
  action?: AuditAction;
  limit?: number;
}

const MEMORY_LIMIT = 10_000;
const ROTATE_BYTES = 5 * 1024 * 1024;
const FLUSH_DELAY_MS = 500;

/**
 * Audit events are appended to a JSON-lines file in batches, so recording an
 * event never rewrites the whole log. The newest events stay in memory for
 * the console's search.
 */
export class AuditLog extends EventEmitter {
  private readonly filePath: string;
  private readonly rotatedPath: string;
  private events: AuditEvent[] = [];
  private pending: string[] = [];
  private flushTimer: NodeJS.Timeout | null = null;
  private writing: Promise<void> = Promise.resolve();

  constructor(dataDir: string) {
    super();
    ensureDir(dataDir);
    this.filePath = path.join(dataDir, 'audit-log.jsonl');
    this.rotatedPath = path.join(dataDir, 'audit-log.1.jsonl');
    this.migrateLegacy(path.join(dataDir, 'audit-log.json'));
    this.events = [...this.readLines(this.rotatedPath), ...this.readLines(this.filePath)].slice(-MEMORY_LIMIT);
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
    if (this.events.length > MEMORY_LIMIT + 1000) {
      this.events = this.events.slice(-MEMORY_LIMIT);
    }
    this.pending.push(JSON.stringify(event));
    this.scheduleFlush();
    this.emit('event', event);
    return event;
  }

  /** Writes everything still queued, synchronously. Used on shutdown. */
  flush(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.pending.length === 0) return;
    const lines = this.pending.splice(0).join('\n') + '\n';
    try {
      this.rotateIfNeeded();
      fs.appendFileSync(this.filePath, lines, 'utf8');
    } catch {
      // The in-memory log still has the events.
    }
  }

  query(query: AuditQuery = {}): AuditEvent[] {
    const limit = Math.min(Math.max(query.limit ?? 200, 1), 1000);
    const search = query.search?.trim().toLowerCase();
    let rows = this.events;
    if (query.action) {
      rows = rows.filter((event) => event.action === query.action);
    }
    if (search) {
      rows = rows.filter((event) => matchesSearch(event, search));
    }
    return rows.slice(-limit).reverse();
  }

  clear(): void {
    this.events = [];
    this.pending = [];
    fs.rmSync(this.filePath, { force: true });
    fs.rmSync(this.rotatedPath, { force: true });
  }

  private scheduleFlush(): void {
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      const lines = this.pending.splice(0).join('\n') + '\n';
      this.writing = this.writing
        .then(async () => {
          this.rotateIfNeeded();
          await fs.promises.appendFile(this.filePath, lines, 'utf8');
        })
        .catch(() => undefined);
    }, FLUSH_DELAY_MS);
    this.flushTimer.unref();
  }

  private rotateIfNeeded(): void {
    try {
      if (fs.statSync(this.filePath).size >= ROTATE_BYTES) {
        fs.rmSync(this.rotatedPath, { force: true });
        fs.renameSync(this.filePath, this.rotatedPath);
      }
    } catch {
      // No file yet.
    }
  }

  private readLines(filePath: string): AuditEvent[] {
    if (!fs.existsSync(filePath)) return [];
    const out: AuditEvent[] = [];
    for (const line of fs.readFileSync(filePath, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line) as AuditEvent);
      } catch {
        // Skip a torn last line from a crash.
      }
    }
    return out;
  }

  private migrateLegacy(legacyPath: string): void {
    if (!fs.existsSync(legacyPath)) return;
    const rows = readJsonFile<AuditEvent[]>(legacyPath, []);
    if (Array.isArray(rows) && rows.length > 0 && !fs.existsSync(this.filePath)) {
      fs.writeFileSync(this.filePath, rows.map((row) => JSON.stringify(row)).join('\n') + '\n', 'utf8');
    }
    fs.renameSync(legacyPath, `${legacyPath}.bak`);
  }
}

export function matchesSearch(event: Pick<AuditEvent, 'action' | 'deviceName' | 'remoteIp' | 'shareId' | 'target' | 'detail'>, search: string): boolean {
  const haystack = [event.action, event.deviceName, event.remoteIp, event.shareId, event.target, event.detail]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  return haystack.includes(search.toLowerCase());
}
