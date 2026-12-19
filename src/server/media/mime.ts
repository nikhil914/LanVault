import path from 'node:path';

const MIME_BY_EXT: Record<string, string> = {
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.ts': 'text/plain; charset=utf-8',
  '.tsx': 'text/plain; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.flac': 'audio/flac',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.mov': 'video/quicktime',
  '.avi': 'video/x-msvideo',
  '.zip': 'application/zip',
  '.7z': 'application/x-7z-compressed',
  '.rar': 'application/vnd.rar',
  '.gz': 'application/gzip',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
};

const PREVIEW_PREFIXES = ['image/', 'audio/', 'video/', 'text/'];
const PREVIEW_EXACT = new Set(['application/pdf', 'application/json; charset=utf-8']);

export function mimeFromName(fileName: string): string {
  const ext = path.extname(fileName).toLowerCase();
  return MIME_BY_EXT[ext] ?? 'application/octet-stream';
}

export function isPreviewable(fileName: string): boolean {
  const mime = mimeFromName(fileName);
  if (PREVIEW_EXACT.has(mime)) return true;
  return PREVIEW_PREFIXES.some((prefix) => mime.startsWith(prefix));
}

export function isInlineMedia(fileName: string): boolean {
  const mime = mimeFromName(fileName);
  return mime.startsWith('image/') || mime.startsWith('audio/') || mime.startsWith('video/') || mime === 'application/pdf' || mime.startsWith('text/');
}

const ACTIVE_CONTENT = new Set([
  'text/html; charset=utf-8',
  'text/javascript; charset=utf-8',
  'application/xml; charset=utf-8',
  'image/svg+xml'
]);

/**
 * Content type used when a shared file is sent to a browser. Types that a
 * browser would execute (HTML, SVG, scripts, XML) are sent as plain text so a
 * file in a share can never run inside the LanVault origin.
 */
export function servedContentType(fileName: string): string {
  const mime = mimeFromName(fileName);
  return ACTIVE_CONTENT.has(mime) ? 'text/plain; charset=utf-8' : mime;
}

export const FILE_RESPONSE_CSP = "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'";
export const PDF_RESPONSE_CSP = "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; frame-ancestors 'self'";
