import { createReadStream, statSync } from 'node:fs';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { sendJson } from './http.js';

/** 单文件下载上限（与上传非图片附件同口径）。 */
export const MAX_DOWNLOAD_BYTES = 512 * 1024 * 1024;

export interface DownloadResponseOptions {
  maxBytes?: number;
  contentType?: string;
  cacheControl?: string;
}

function cleanName(name: string): string {
  const base = path.basename(name.replaceAll('\\', '/')).replace(/[\r\n]+/g, ' ').trim();
  return base || 'download';
}

/** RFC 5987 值编码：encodeURIComponent 留了 '()*，按规范一并转义。 */
function rfc5987(value: string): string {
  return encodeURIComponent(value).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function contentDisposition(name: string): string {
  const safe = cleanName(name);
  const ascii = safe.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_') || 'download';
  return `attachment; filename="${ascii}"; filename*=UTF-8''${rfc5987(safe)}`;
}

type RangeResult = { start: number; end: number } | 'invalid' | null;

function parseRange(header: string | undefined, size: number): RangeResult {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m) return 'invalid';
  const [, rawStart, rawEnd] = m;
  if (!rawStart && !rawEnd) return 'invalid';
  if (size === 0) return 'invalid';
  let start: number;
  let end: number;
  if (!rawStart) {
    const suffix = Number(rawEnd);
    if (!Number.isInteger(suffix) || suffix <= 0) return 'invalid';
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd ? Number(rawEnd) : size - 1;
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start) return 'invalid';
    end = Math.min(end, size - 1);
  }
  if (start >= size) return 'invalid';
  return { start, end };
}

function writeHeaders(
  res: ServerResponse,
  name: string,
  totalSize: number,
  range: { start: number; end: number } | null,
  opts: DownloadResponseOptions,
): void {
  const bodySize = range ? range.end - range.start + 1 : totalSize;
  res.writeHead(range ? 206 : 200, {
    'content-type': opts.contentType ?? 'application/octet-stream',
    'content-length': String(bodySize),
    'accept-ranges': 'bytes',
    'content-disposition': contentDisposition(name),
    'cache-control': opts.cacheControl ?? 'private, max-age=60',
    ...(range ? { 'content-range': `bytes ${range.start}-${range.end}/${totalSize}` } : {}),
  });
}

function sendBytes(
  req: IncomingMessage,
  res: ServerResponse,
  size: number,
  name: string,
  opts: DownloadResponseOptions,
  pipe: (range: { start: number; end: number } | null) => void,
): void {
  const maxBytes = opts.maxBytes ?? MAX_DOWNLOAD_BYTES;
  if (size > maxBytes) {
    sendJson(res, 413, { error: 'File too large' });
    return;
  }
  const parsed = size === 0 ? null : parseRange(req.headers.range, size);
  if (parsed === 'invalid') {
    res.writeHead(416, {
      'content-range': `bytes */${size}`,
      'accept-ranges': 'bytes',
    });
    res.end();
    return;
  }
  writeHeaders(res, name, size, parsed, opts);
  if (req.method === 'HEAD' || size === 0) {
    res.end();
    return;
  }
  pipe(parsed);
}

/** 原样流式下载：Range/HEAD 与统一 Content-Disposition，调用方负责鉴权与路径校验。 */
export function sendFileDownload(
  req: IncomingMessage,
  res: ServerResponse,
  abs: string,
  name: string,
  opts: DownloadResponseOptions = {},
): void {
  let size: number;
  try {
    const st = statSync(abs);
    if (!st.isFile()) {
      sendJson(res, 404, { error: 'File not found' });
      return;
    }
    size = st.size;
  } catch {
    sendJson(res, 404, { error: 'File not found' });
    return;
  }
  sendBytes(req, res, size, name, opts, (range) => {
    const stream = createReadStream(abs, range ? { start: range.start, end: range.end } : undefined);
    res.on('close', () => stream.destroy());
    stream.on('error', () => {
      if (!res.writableEnded) res.destroy();
    });
    stream.pipe(res);
  });
}

/** 内存中的小件（zip 成员等）走同一套 Range/响应头。 */
export function sendBufferDownload(
  req: IncomingMessage,
  res: ServerResponse,
  bytes: Buffer,
  name: string,
  opts: DownloadResponseOptions = {},
): void {
  sendBytes(req, res, bytes.length, name, opts, (range) => {
    res.end(range ? bytes.subarray(range.start, range.end + 1) : bytes);
  });
}
