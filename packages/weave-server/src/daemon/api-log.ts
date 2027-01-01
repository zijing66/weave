import type { IncomingMessage, ServerResponse } from 'node:http';
import { appendFile, mkdir, readdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { getApiLogsDir } from '../db/paths.js';

/**
 * 接口日志：每个 HTTP 请求落一行 JSON（按本地小时切文件，只留最近 24 个）。
 * 写入恒走异步串行链、失败静默——日志不许拖慢或打断请求路径。出入参先截断脱敏
 * 再落盘（超长字段换占位符、凭据类键打码），行保持 JSON 可解析。
 */

/** 单侧出入参捕获上限（字节）：超了整段换占位符。 */
const CAPTURE_BYTES = 8 * 1024;
const MAX_STR = 2_000;
const MAX_ARR = 50;
const MAX_DEPTH = 6;
/** 保留的小时文件数（= 24 小时）。 */
export const MAX_LOG_FILES = 24;

const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 1_000;

/** 凭据类键：值一律 `[redacted]`（日志是落盘面，绝不落真值）。精确键（toLowerCase 后比对）。 */
const REDACT_KEYS = new Set([
  'password',
  'apikey',
  // harness-config / onboarding 的网关令牌（authToken）与 Server酱的 sendKey：
  // 驼峰经 toLowerCase 后的变体，精确键表收口。
  'authtoken',
  'sendkey',
  'privatekey',
  // 编排 webhook 节点 / extensions 绑定的入口令牌（webhookToken，走请求体）。
  'webhooktoken',
  // notify-channels email 通道的 SMTP 密码（config.pass，随整份 config 回显）。
  'pass',
  'token',
  'secret',
  'authorization',
  'cookie',
  'x-weave-local',
  // Web Push 订阅的载荷加密私密钥（keys.auth，见 routes/watches.ts 的 subscribe）。
  'auth',
  'p256dh',
]);

/**
 * 调用来源（RPG 稿§七的 origin 词表）：`user`（web/CLI 认证会话手动）/
 * `mcp`（MCP 工具调用）/ `webhook` / `peer`（联邦转发，P5）/ `cli`。
 * 识别 = `x-weave-origin` 头优先，缺省按路径派生（webhook 入口），否则 `user`。
 */
export type ApiLogOrigin = 'user' | 'mcp' | 'webhook' | 'peer' | 'cli';

const ORIGIN_VALUES = new Set(['user', 'mcp', 'webhook', 'peer', 'cli']);

/** 单点派生（挂点 = weaveRequestHandler 一处，不在各 handler 手改）。 */
export function originOf(req: IncomingMessage): ApiLogOrigin {
  const header = req.headers['x-weave-origin'];
  if (typeof header === 'string' && ORIGIN_VALUES.has(header)) return header as ApiLogOrigin;
  const url = req.url ?? '';
  if (url.startsWith('/webhooks/orchestrate/')) return 'webhook';
  // 联邦门（F1）：对端来的 pair/heartbeat/caps/call 都是 per-peer token 门内的
  // 机器请求（管理面 /federation/peers、pairing/offer、discover 是用户在 web
  // 操作，仍归 user 档）。
  if (/^\/federation\/(pair|heartbeat|caps|call)(\/|$|\?)/.test(url)) return 'peer';
  return 'user';
}

export interface ApiLogEntry {
  ts: string;
  method: string;
  path: string;
  status: number;
  durationMs: number;
  ip: string;
  origin?: ApiLogOrigin;
  ua?: string;
  req?: unknown;
  res?: unknown;
  resBytes?: number;
  stream?: boolean;
  aborted?: boolean;
}

export interface ApiLogQuery {
  from?: string;
  to?: string;
  path?: string;
  method?: string;
  status?: number;
  origin?: ApiLogOrigin;
  limit?: number;
}

/** 路径类键：值一律 `[redacted-path]`（日志是落盘面，不落真实路径）。 */
const PATH_KEYS = new Set([
  'path',
  'paths',
  'rel',
  'relpath',
  'relativepath',
  'root',
  'roots',
  'cwd',
  'dir',
  'file',
  'filepath',
  'abspath',
  'absolutepath',
  'projectpath',
  'rootpath',
  'targetpath',
  'sourcepath',
  'entry',
]);

function redactPathValue(value: unknown): unknown {
  if (typeof value === 'string') return '[redacted-path]';
  if (Array.isArray(value)) return value.map((v) => (typeof v === 'string' ? '[redacted-path]' : scrub(v, 1)));
  return value;
}

/** 超长/过深换占位符，凭据键打码；结果仍是可 JSON.stringify 的结构。 */
function scrub(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') {
    return value.length > MAX_STR ? `[truncated ${value.length} chars]` : value;
  }
  if (Array.isArray(value)) {
    if (depth >= MAX_DEPTH) return '[depth-limited]';
    const out = value.slice(0, MAX_ARR).map((v) => scrub(v, depth + 1));
    if (value.length > MAX_ARR) out.push(`[truncated ${value.length - MAX_ARR} items]`);
    return out;
  }
  if (value && typeof value === 'object') {
    if (depth >= MAX_DEPTH) return '[depth-limited]';
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      const key = k.toLowerCase();
      if (REDACT_KEYS.has(key)) out[k] = '[redacted]';
      else if (PATH_KEYS.has(key)) out[k] = redactPathValue(v);
      else out[k] = scrub(v, depth + 1);
    }
    return out;
  }
  return value;
}

function shapeBody(captured: string, totalBytes: number): unknown {
  if (totalBytes > CAPTURE_BYTES) return `[truncated body ${totalBytes} bytes]`;
  try {
    return scrub(JSON.parse(captured));
  } catch {
    return scrub(captured);
  }
}

function maskQueryValue(key: string): boolean {
  return PATH_KEYS.has(key.toLowerCase());
}

/** 路径里的凭据段脱敏：webhook token 就是一条可直接重放的凭证，绝不落盘。 */
export function maskPath(url: string): string {
  const masked = url
    .replace(/^(\/webhooks\/orchestrate\/)[^?]+/, '$1[redacted]')
    .replace(/^(\/webhooks\/extensions\/)[^?]+/, '$1[redacted]');
  const q = masked.indexOf('?');
  if (q < 0) return masked;
  const base = masked.slice(0, q);
  const query = masked
    .slice(q + 1)
    .split('&')
    .map((part) => {
      const eq = part.indexOf('=');
      if (eq < 0) return part;
      let key = part.slice(0, eq);
      try {
        key = decodeURIComponent(key);
      } catch {
        // malformed key 原样保留
      }
      return maskQueryValue(key) ? `${part.slice(0, eq)}=[redacted-path]` : part;
    })
    .join('&');
  return `${base}?${query}`;
}

/** 本地小时戳文件名：`api-YYYY-MM-DDTHH.jsonl`。 */
export function logFileFor(dir: string, at: Date): string {
  const p = (n: number): string => String(n).padStart(2, '0');
  const stamp = `${at.getFullYear()}-${p(at.getMonth() + 1)}-${p(at.getDate())}T${p(at.getHours())}`;
  return path.join(dir, `api-${stamp}.jsonl`);
}

function hourOf(file: string): string | null {
  const m = path.basename(file).match(/^api-(\d{4}-\d{2}-\d{2}T\d{2})\.jsonl$/);
  return m ? m[1]! : null;
}

/** 请求体旁路（readBody 收完流时上报）：登记的是**逐请求**闭包，并发请求各记各的。 */
const bound = new WeakMap<IncomingMessage, (text: string) => void>();
const responseJson = new WeakMap<ServerResponse, { text: string; bytes: number }>();

export function noteRequestBody(req: IncomingMessage, text: string): void {
  bound.get(req)?.(text);
}

export function noteResponseJson(res: ServerResponse, text: string): void {
  responseJson.set(res, { text, bytes: Buffer.byteLength(text, 'utf8') });
}

export class ApiLogger {
  private readonly dir: string;
  private chain: Promise<void> = Promise.resolve();

  constructor(opts: { dir?: string } = {}) {
    this.dir = opts.dir ?? getApiLogsDir();
  }

  /** 挂上计时与响应捕获；响应收尾（finish/abort）即落一行。 */
  begin(req: IncomingMessage, res: ServerResponse): void {
    const start = Date.now();
    const chunks: Buffer[] = [];
    let captured = 0;
    let resBytes = 0;
    let reqText = '';
    let reqBytes = 0;
    let done = false;

    bound.set(req, (text: string) => {
      reqText = text;
      reqBytes = Buffer.byteLength(text, 'utf8');
    });

    const capture = (chunk: unknown): void => {
      const buf = Buffer.isBuffer(chunk)
        ? chunk
        : Buffer.from(typeof chunk === 'string' ? chunk : String(chunk ?? ''), 'utf8');
      resBytes += buf.length;
      if (captured < CAPTURE_BYTES) {
        const take = buf.subarray(0, CAPTURE_BYTES - captured);
        chunks.push(take);
        captured += take.length;
      }
    };
    const origWrite = res.write.bind(res);
    const origEnd = res.end.bind(res);
    // writeHead 直写网络、不进 getHeader 缓存——content-type 从这里旁路记一份。
    let headType = '';
    const origWriteHead = res.writeHead.bind(res);
    res.writeHead = ((...args: unknown[]) => {
      const headers = args[1];
      if (headers && typeof headers === 'object' && !Array.isArray(headers)) {
        const rec = headers as Record<string, unknown>;
        const t = rec['content-type'] ?? rec['Content-Type'];
        if (typeof t === 'string') headType = t;
      }
      return (origWriteHead as (...a: unknown[]) => unknown)(...args);
    }) as typeof res.writeHead;
    res.write = ((chunk: unknown, ...rest: unknown[]) => {
      capture(chunk);
      return (origWrite as (...a: unknown[]) => unknown)(chunk, ...rest);
    }) as typeof res.write;
    res.end = ((chunk?: unknown, ...rest: unknown[]) => {
      if (typeof chunk !== 'function' && chunk != null) capture(chunk);
      return (origEnd as (...a: unknown[]) => unknown)(chunk, ...rest);
    }) as typeof res.end;

    const finish = (): void => {
      if (done) return;
      done = true;
      const ctype = String(res.getHeader('content-type') ?? '') || headType;
      const stream = ctype.includes('event-stream');
      const entry: ApiLogEntry = {
        ts: new Date(start).toISOString(),
        method: req.method ?? 'GET',
        path: maskPath(req.url ?? '/'),
        status: res.statusCode,
        durationMs: Date.now() - start,
        ip: (req.socket?.remoteAddress ?? '').replace(/^::ffff:/, ''),
        origin: originOf(req),
        resBytes,
      };
      const ua = req.headers['user-agent'];
      if (typeof ua === 'string' && ua) entry.ua = ua.slice(0, 120);
      const loggedJson = responseJson.get(res);
      responseJson.delete(res);
      if (reqBytes) entry.req = shapeBody(reqText, reqBytes);
      if (stream) entry.stream = true;
      else if (loggedJson) entry.res = shapeBody(loggedJson.text, loggedJson.bytes);
      else if (resBytes) entry.res = shapeBody(Buffer.concat(chunks).toString('utf8'), resBytes);
      if (!res.writableEnded) entry.aborted = true;
      this.write(logFileFor(this.dir, new Date(start)), `${JSON.stringify(entry)}\n`);
    };
    res.on('finish', finish);
    res.on('close', finish);
  }

  /** 落盘恒异步：串行链保序，失败静默（日志不打扰请求路径）。 */
  private write(file: string, line: string): void {
    this.chain = this.chain.then(async () => {
      try {
        await mkdir(this.dir, { recursive: true });
        await appendFile(file, line, 'utf8');
        await this.purge();
      } catch {
        // 日志写失败不回抛
      }
    });
  }

  /** 只留最近 MAX_LOG_FILES 个小时文件（按文件名小时序）。 */
  private async purge(): Promise<void> {
    const names = (await readdir(this.dir)).filter((n) => hourOf(n) != null);
    if (names.length <= MAX_LOG_FILES) return;
    names.sort();
    for (const old of names.slice(0, names.length - MAX_LOG_FILES)) {
      await rm(path.join(this.dir, old), { force: true });
    }
  }

  /** 测试/关停用：等在写的链落地。 */
  onIdle(): Promise<void> {
    return this.chain;
  }

  /** 只读查询：按小时文件倒序扫，过滤后截到 limit。 */
  async query(q: ApiLogQuery): Promise<{ entries: ApiLogEntry[]; files: number }> {
    const names = (await readdir(this.dir).catch(() => [] as string[]))
      .filter((n) => hourOf(n) != null)
      .sort()
      .reverse();
    const limit = Math.min(Math.max(q.limit ?? DEFAULT_LIMIT, 1), MAX_LIMIT);
    const from = q.from ? Date.parse(q.from) : NaN;
    const to = q.to ? Date.parse(q.to) : NaN;
    const entries: ApiLogEntry[] = [];
    for (const name of names) {
      if (entries.length >= limit) break;
      const text = await readFile(path.join(this.dir, name), 'utf8').catch(() => '');
      for (const line of text.split('\n').reverse()) {
        if (!line.trim()) continue;
        let entry: ApiLogEntry;
        try {
          entry = JSON.parse(line) as ApiLogEntry;
        } catch {
          continue;
        }
        const at = Date.parse(entry.ts);
        if (Number.isFinite(from) && at < from) continue;
        if (Number.isFinite(to) && at > to) continue;
        if (q.status != null && entry.status !== q.status) continue;
        if (q.method && entry.method.toUpperCase() !== q.method.toUpperCase()) continue;
        if (q.origin && entry.origin !== q.origin) continue;
        if (q.path && !entry.path.includes(q.path)) continue;
        entries.push(entry);
        if (entries.length >= limit) break;
      }
    }
    return { entries, files: names.length };
  }
}
