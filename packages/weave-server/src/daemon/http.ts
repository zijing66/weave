import type { IncomingMessage, ServerResponse } from 'node:http';
import { gzipSync } from 'node:zlib';
import { noteRequestBody, noteResponseJson } from './api-log.js';

/** Collect the request body into a string. */
export function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      noteRequestBody(req, text);
      resolve(text);
    });
    req.on('error', reject);
  });
}

/** Parse the request body as JSON; callers catch parse errors themselves. */
export async function readJson(req: IncomingMessage): Promise<unknown> {
  return JSON.parse(await readBody(req));
}

/**
 * 原始字节（分块上传）：不转字符串（二进制会被 UTF-8 解坏），超上限即断流拒绝。
 * 不走 `noteRequestBody`——请求体日志只记可读文本，二进制分块没有记录价值。
 */
export function readRawBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (c: Buffer) => {
      total += c.length;
      if (total > maxBytes) {
        req.destroy();
        reject(new Error('body too large'));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

const GZIP_MIN_BYTES = 32 * 1024;

/** Write a JSON response with status. */
export function sendJson(res: ServerResponse, status: number, data: unknown): void {
  const json = JSON.stringify(data);
  noteResponseJson(res, json);
  res.statusCode = status;
  res.setHeader('content-type', 'application/json');
  const req = (res as { req?: IncomingMessage }).req;
  const accept = req?.headers['accept-encoding'];
  if (
    typeof accept === 'string' &&
    accept.includes('gzip') &&
    Buffer.byteLength(json, 'utf8') >= GZIP_MIN_BYTES &&
    !res.getHeader('content-encoding')
  ) {
    res.setHeader('content-encoding', 'gzip');
    res.setHeader('vary', 'Accept-Encoding');
    res.end(gzipSync(Buffer.from(json, 'utf8'), { level: 4 }));
    return;
  }
  res.end(json);
}
