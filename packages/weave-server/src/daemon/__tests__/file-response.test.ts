import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sendBufferDownload, sendFileDownload } from '../file-response.js';

type Captured = {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
  finished: Promise<void>;
  res: ServerResponse;
};

function makeRes(): Captured {
  const headers: Record<string, string> = {};
  const chunks: Buffer[] = [];
  const out: Captured = {
    status: 0,
    headers,
    body: Buffer.alloc(0),
    finished: Promise.resolve(),
    res: null as unknown as ServerResponse,
  };
  const writable = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      cb();
    },
    final(cb) {
      out.body = Buffer.concat(chunks);
      cb();
    },
  }) as Writable & ServerResponse;
  Object.defineProperty(writable, 'statusCode', {
    get: () => out.status,
    set: (code: number) => {
      out.status = code;
    },
  });
  writable.setHeader = (k: string, v: string | number | readonly string[]) => {
    headers[k.toLowerCase()] = String(v);
  };
  writable.writeHead = ((code: number, hdrs?: Record<string, string>) => {
    out.status = code;
    for (const [k, v] of Object.entries(hdrs ?? {})) headers[k.toLowerCase()] = v;
    return writable;
  }) as ServerResponse['writeHead'];
  out.finished = new Promise<void>((resolve) => {
    writable.once('finish', resolve);
  });
  out.res = writable;
  return out;
}

function req(method = 'GET', range?: string): IncomingMessage {
  return {
    method,
    headers: range ? { range } : {},
  } as unknown as IncomingMessage;
}

describe('file-response', () => {
  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'weave-fresp-'));
    file = join(dir, 'data.txt');
    writeFileSync(file, '0123456789');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('整份下载带 Content-Disposition（含中文 RFC 5987 名）与 Range 能力头', async () => {
    const out = makeRes();
    sendFileDownload(req(), out.res, file, '报告 "final".txt');
    await out.finished;
    expect(out.status).toBe(200);
    expect(out.body.toString()).toBe('0123456789');
    expect(out.headers['content-length']).toBe('10');
    expect(out.headers['accept-ranges']).toBe('bytes');
    expect(out.headers['content-disposition']).toContain('attachment;');
    expect(out.headers['content-disposition']).toContain('filename="');
    expect(out.headers['content-disposition']).toContain("filename*=UTF-8''");
  });

  it('Range 返回 206 与 Content-Range', async () => {
    const out = makeRes();
    sendFileDownload(req('GET', 'bytes=2-4'), out.res, file, 'data.txt');
    await out.finished;
    expect(out.status).toBe(206);
    expect(out.headers['content-range']).toBe('bytes 2-4/10');
    expect(out.headers['content-length']).toBe('3');
    expect(out.body.toString()).toBe('234');
  });

  it('后缀 Range 与越界 Range', async () => {
    const suffix = makeRes();
    sendFileDownload(req('GET', 'bytes=-3'), suffix.res, file, 'data.txt');
    await suffix.finished;
    expect(suffix.status).toBe(206);
    expect(suffix.body.toString()).toBe('789');

    const invalid = makeRes();
    sendFileDownload(req('GET', 'bytes=20-30'), invalid.res, file, 'data.txt');
    await invalid.finished;
    expect(invalid.status).toBe(416);
    expect(invalid.headers['content-range']).toBe('bytes */10');
  });

  it('HEAD 不带 body；超过上限返回 413；文件不存在 404', async () => {
    const head = makeRes();
    sendFileDownload(req('HEAD'), head.res, file, 'data.txt');
    await head.finished;
    expect(head.status).toBe(200);
    expect(head.body.length).toBe(0);
    expect(head.headers['content-length']).toBe('10');

    const tooBig = makeRes();
    sendFileDownload(req(), tooBig.res, file, 'data.txt', { maxBytes: 4 });
    await tooBig.finished;
    expect(tooBig.status).toBe(413);

    const missing = makeRes();
    sendFileDownload(req(), missing.res, join(dir, 'nope.txt'), 'nope.txt');
    await missing.finished;
    expect(missing.status).toBe(404);
  });

  it('sendBufferDownload 走同一套 Range 与 headers', async () => {
    const out = makeRes();
    sendBufferDownload(req('GET', 'bytes=3-5'), out.res, Buffer.from('abcdefgh'), 'a.bin', {
      contentType: 'application/zip',
    });
    await out.finished;
    expect(out.status).toBe(206);
    expect(out.headers['content-type']).toBe('application/zip');
    expect(out.body.toString()).toBe('def');
  });
});
