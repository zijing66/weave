import https from 'node:https';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { DAEMON_HOST, daemonCertsDir } from '@weavecode/server';

/**
 * CLI → daemon 的 HTTPS 请求（2026-11-23 裁决 HTTP 下线，daemon 唯一面是自签
 * HTTPS）。fetch 不认自签 ⇒ 用 node:https 并把盘上 CA 证书当信任锚钉住——证书
 * 就是 daemon 启动期写的那份（`<dataDir>/local/certs/ca.crt`，旧版单件自签时
 * 退回 `host.crt`），服务器叶子由它签发、SAN 含 localhost 与 127.0.0.1，等于是
 * 本机身份校验而非「关掉校验」。
 */
export interface DaemonResponse {
  ok: boolean;
  status: number;
  text: () => Promise<string>;
  json: () => Promise<unknown>;
}

export interface DaemonRequestOptions {
  port: number;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
}

export function daemonCaPem(): string | undefined {
  for (const name of ['ca.crt', 'host.crt']) {
    try {
      return readFileSync(path.join(daemonCertsDir(), name), 'utf8');
    } catch {
      // 继续试下一份；都没有 = daemon 还没起来过，交给调用方按离线处理
    }
  }
  return undefined;
}

export function daemonFetch(pathname: string, opts: DaemonRequestOptions): Promise<DaemonResponse> {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        host: DAEMON_HOST,
        port: opts.port,
        path: pathname,
        method: opts.method ?? 'GET',
        headers: opts.headers,
        ca: daemonCaPem(),
        signal: opts.signal,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          const status = res.statusCode ?? 0;
          resolve({
            ok: status >= 200 && status < 300,
            status,
            text: async () => text,
            json: async () => JSON.parse(text) as unknown,
          });
        });
      },
    );
    req.on('error', reject);
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}
