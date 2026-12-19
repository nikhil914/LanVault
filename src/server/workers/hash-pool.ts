import os from 'node:os';
import { createHash } from 'node:crypto';
import { Worker } from 'node:worker_threads';

interface PendingJob {
  id: number;
  bytes: Buffer;
  resolve: (hex: string) => void;
  reject: (error: Error) => void;
}

interface PoolWorker {
  worker: Worker;
  busy: boolean;
}

function workerUrl(): URL {
  const extension = import.meta.url.endsWith('.ts') ? 'ts' : 'js';
  return new URL(`./sha256-worker.${extension}`, import.meta.url);
}

export class HashPool {
  private readonly workers: PoolWorker[] = [];
  private readonly queue: PendingJob[] = [];
  private nextId = 1;
  private readonly jobs = new Map<number, PendingJob>();

  constructor(size = Math.max(2, Math.min(os.cpus().length - 1, 6))) {
    for (let i = 0; i < size; i += 1) {
      this.spawn();
    }
  }

  sha256(bytes: Buffer): Promise<string> {
    if (this.workers.length === 0) {
      return Promise.resolve(createHash('sha256').update(bytes).digest('hex'));
    }
    return new Promise((resolve) => {
      const job: PendingJob = {
        id: this.nextId++,
        bytes,
        resolve,
        reject: () => resolve(createHash('sha256').update(bytes).digest('hex'))
      };
      this.jobs.set(job.id, job);
      this.queue.push(job);
      this.pump();
    });
  }

  async close(): Promise<void> {
    await Promise.all(this.workers.map((entry) => entry.worker.terminate()));
    this.workers.length = 0;
  }

  private spawn(): void {
    try {
      const worker = new Worker(workerUrl());
      worker.unref();
      const entry: PoolWorker = { worker, busy: false };
      worker.on('message', (message: { id: number; hex: string }) => {
        const job = this.jobs.get(message.id);
        this.jobs.delete(message.id);
        entry.busy = false;
        job?.resolve(message.hex);
        this.pump();
      });
      worker.on('error', (error) => {
        entry.busy = false;
        for (const job of this.jobs.values()) {
          job.reject(error);
        }
        this.jobs.clear();
      });
      this.workers.push(entry);
    } catch {
      // Fall back to inline hashing if a worker cannot be created.
    }
  }

  private pump(): void {
    const idle = this.workers.find((entry) => !entry.busy);
    const job = this.queue.shift();
    if (!idle || !job) {
      if (job) this.queue.unshift(job);
      return;
    }
    idle.busy = true;
    idle.worker.postMessage({ id: job.id, bytes: job.bytes });
  }
}

export const hashPool = new HashPool();
