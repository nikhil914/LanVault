const CHUNK = 4 * 1024 * 1024;

async function sha256Hex(buffer: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function uploadFile(options: {
  shareId: string;
  relativeDir: string;
  file: File;
  conflictMode: 'keep-both' | 'overwrite' | 'skip';
  onProgress?: (sent: number, total: number) => void;
}): Promise<void> {
  const initRes = await fetch('/api/uploads/init', {
    method: 'POST',
    credentials: 'include',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      shareId: options.shareId,
      relativeDir: options.relativeDir,
      fileName: options.file.name,
      size: options.file.size,
      conflictMode: options.conflictMode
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
  if (init.status === 'skipped') return;

  const chunkSize = init.chunkSize || CHUNK;
  let sent = init.receivedChunks.length * chunkSize;
  for (let index = 0; index < init.totalChunks; index += 1) {
    if (init.receivedChunks.includes(index)) continue;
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
        await new Promise((resolve) => setTimeout(resolve, 500 * attempt));
      }
    }
    sent = Math.min(options.file.size, start + buffer.byteLength);
    options.onProgress?.(sent, options.file.size);
  }

  const complete = await fetch(`/api/uploads/${init.uploadId}/complete`, {
    method: 'POST',
    credentials: 'include'
  });
  if (!complete.ok) {
    const body = await complete.json() as { error?: { message: string } };
    throw new Error(body.error?.message ?? 'Upload complete failed');
  }
}
