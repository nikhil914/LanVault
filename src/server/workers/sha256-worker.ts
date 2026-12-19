import { createHash } from 'node:crypto';
import { parentPort } from 'node:worker_threads';

parentPort?.on('message', (message: { id: number; bytes: Uint8Array }) => {
  const hex = createHash('sha256').update(message.bytes).digest('hex');
  parentPort?.postMessage({ id: message.id, hex });
});
