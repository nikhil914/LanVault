const UPLOAD_CONCURRENCY = 4;

const CHUNK = 4 * 1024 * 1024;

async function sha256Hex(buffer: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function resumeKey(shareId: string, relativeDir: string, file: File): string {
  return `lanvault-upload:${shareId}:${relativeDir}:${file.name}:${file.size}:${file.lastModified}`;
}

export async function uploadFile(options: {
  shareId: string;
  relativeDir: string;
  file: File;
  conflictMode: 'keep-both' | 'overwrite' | 'skip';
  onProgress?: (sent: number, total: number) => void;
}): Promise<void> {
  const key = resumeKey(options.shareId, options.relativeDir, options.file);
  const resumeUploadId = localStorage.getItem(key) ?? undefined;
  const initRes = await fetch('/api/uploads/init', {
    method: 'POST',
    credentials: 'include',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      shareId: options.shareId,
      relativeDir: options.relativeDir,
      fileName: options.file.name,
      size: options.file.size,
      conflictMode: options.conflictMode,
      resumeUploadId
    })
  });
  const init = await initRes.json() as {
    uploadId: string;
    chunkSize: number;
    totalChunks: number;
    receivedChunks: number[];
    status: string;
    error?: { message: string };
  };
  if (!initRes.ok) throw new Error(init.error?.message ?? 'Upload init failed');
  if (init.status === 'skipped') {
    localStorage.removeItem(key);
    return;
  }
  localStorage.setItem(key, init.uploadId);

  const chunkSize = init.chunkSize || CHUNK;
  const pending = Array.from({ length: init.totalChunks }, (_, index) => index).filter(
    (index) => !init.receivedChunks.includes(index)
  );
  let sent = init.receivedChunks.reduce((sum, index) => {
    const start = index * chunkSize;
    return sum + Math.min(chunkSize, options.file.size - start);
  }, 0);
  options.onProgress?.(sent, options.file.size);

  async function sendChunk(index: number): Promise<void> {
    const start = index * chunkSize;
    const blob = options.file.slice(start, Math.min(start + chunkSize, options.file.size));
    const buffer = await blob.arrayBuffer();
    const checksum = await sha256Hex(buffer);
    let attempt = 0;
    while (true) {
      try {
        const put = await fetch(`/api/uploads/${init.uploadId}/chunks/${index}`, {
          method: 'PUT',
          credentials: 'include',
          headers: {
            'content-type': 'application/octet-stream',
            'x-chunk-sha256': checksum
          },
          body: buffer
        });
        if (!put.ok) {
          const body = await put.json() as { error?: { message: string } };
          throw new Error(body.error?.message ?? 'Chunk upload failed');
        }
        break;
      } catch (error) {
        attempt += 1;
        if (attempt >= 5) throw error;
        await new Promise((resolve) => setTimeout(resolve, 250 * attempt));
      }
    }
    sent += buffer.byteLength;
    options.onProgress?.(Math.min(sent, options.file.size), options.file.size);
  }

  const workers = Array.from({ length: Math.min(UPLOAD_CONCURRENCY, Math.max(pending.length, 1)) }, async () => {
    while (pending.length > 0) {
      const index = pending.shift();
      if (index === undefined) return;
      await sendChunk(index);
    }
  });
  await Promise.all(workers);

  const complete = await fetch(`/api/uploads/${init.uploadId}/complete`, {
    method: 'POST',
    credentials: 'include'
  });
  if (!complete.ok) {
    const body = await complete.json() as { error?: { message: string } };
    throw new Error(body.error?.message ?? 'Upload complete failed');
  }
  localStorage.removeItem(key);
}
