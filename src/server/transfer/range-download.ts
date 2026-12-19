import fs from 'node:fs';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { FILE_RESPONSE_CSP, PDF_RESPONSE_CSP, isInlineMedia, servedContentType } from '../media/mime.js';
import { parseRangeHeader, RangeNotSatisfiableError } from './range.js';

export interface StreamFileOptions {
  absolutePath: string;
  downloadName: string;
  asAttachment: boolean;
}

export async function streamFileWithRange(
  request: FastifyRequest,
  reply: FastifyReply,
  options: StreamFileOptions
): Promise<void> {
  const stat = fs.statSync(options.absolutePath);
  if (!stat.isFile()) {
    await reply.code(400).send({ error: { code: 'NOT_A_FILE', message: 'Path is not a file.' } });
    return;
  }

  const size = stat.size;
  const mime = servedContentType(options.downloadName);
  reply.header('Accept-Ranges', 'bytes');
  reply.header('Content-Type', mime);
  reply.header('X-Content-Type-Options', 'nosniff');
  if (mime === 'application/pdf') {
    // Chrome will not render PDFs inside a sandboxed document, so PDFs get a
    // locked-down policy that still allows the in-app preview frame.
    reply.header('Content-Security-Policy', PDF_RESPONSE_CSP);
    reply.header('X-Frame-Options', 'SAMEORIGIN');
  } else {
    reply.header('Content-Security-Policy', FILE_RESPONSE_CSP);
  }
  reply.header('Last-Modified', stat.mtime.toUTCString());
  reply.header('Cache-Control', 'private, no-store');

  const dispositionType = options.asAttachment || !isInlineMedia(options.downloadName) ? 'attachment' : 'inline';
  reply.header(
    'Content-Disposition',
    `${dispositionType}; filename*=UTF-8''${encodeURIComponent(options.downloadName)}`
  );

  let range;
  try {
    range = parseRangeHeader(request.headers.range, size);
  } catch (error) {
    if (error instanceof RangeNotSatisfiableError) {
      reply.header('Content-Range', `bytes */${size}`);
      await reply.code(416).send();
      return;
    }
    throw error;
  }

  if (!range) {
    reply.header('Content-Length', String(size));
    if (request.method === 'HEAD') {
      await reply.code(200).send();
      return;
    }
    const stream = fs.createReadStream(options.absolutePath);
    await reply.code(200).send(stream);
    return;
  }

  const chunkSize = range.end - range.start + 1;
  reply.header('Content-Range', `bytes ${range.start}-${range.end}/${size}`);
  reply.header('Content-Length', String(chunkSize));
  if (request.method === 'HEAD') {
    await reply.code(206).send();
    return;
  }
  const stream = fs.createReadStream(options.absolutePath, { start: range.start, end: range.end });
  await reply.code(206).send(stream);
}
