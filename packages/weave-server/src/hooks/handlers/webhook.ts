import { createHmac, randomUUID } from 'node:crypto';
import type { HookRule } from '@weavecode/core';

/** 事件摘要——出站 webhook body 只带这些字段（不透传全量 toolResponse，收窄外泄面）。 */
export interface EventSummary {
  ruleId: string;
  ruleName: string;
  projectId: number;
  sessionId: string | null;
  event: string;
  toolName: string | null;
  /** toolInput.file_path（若事件携带）。 */
  filePath: string | null;
  cwd: string | null;
  at: string;
}

export interface WebhookResult {
  ok: boolean;
  status: 'succeeded' | 'failed' | 'timeout';
  output?: string;
  error?: string;
}

const WEBHOOK_TIMEOUT_MS = 5_000;
const RESPONSE_TRUNCATE = 4_096;

/**
 * 出站 POST 的唯一 HTTP 边界（hook 规则与编排出口共用）：仅 http/https、5s 超时、
 * 响应体截断 4KB、可选 HMAC-SHA256 签名头 `X-Weave-Signature: sha256=<hex>`
 * （secret 即签名密钥）。body 为任意可序列化载荷（形状归调用方）。
 * `codeProbe`：HTTP 2xx 后再探响应体的平台业务码（群机器人 200+errcode≠0 的拒收）。
 */
export async function postJson(
  rawUrl: string,
  secret: string | undefined,
  body: unknown,
  fetchImpl: typeof fetch = fetch,
  codeProbe?: (bodyText: string) => string | null,
  extraHeaders?: Record<string, string>,
): Promise<WebhookResult> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return { ok: false, status: 'failed', error: `invalid url: ${rawUrl}` };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, status: 'failed', error: `unsupported protocol: ${url.protocol}` };
  }

  const payload = JSON.stringify(body);
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'user-agent': 'weave-daemon',
    ...extraHeaders,
  };
  if (secret) {
    headers['x-weave-signature'] = `sha256=${createHmac('sha256', secret).update(payload).digest('hex')}`;
  }

  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers,
      body: payload,
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
    });
    const text = (await res.text()).slice(0, RESPONSE_TRUNCATE);
    if (res.ok) {
      const probe = codeProbe?.(text);
      if (probe) {
        return { ok: false, status: 'failed', error: probe, output: text };
      }
      return { ok: true, status: 'succeeded', output: text || `HTTP ${res.status}` };
    }
    return { ok: false, status: 'failed', error: `HTTP ${res.status}`, output: text };
  } catch (err) {
    const isTimeout = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
    return {
      ok: false,
      status: isTimeout ? 'timeout' : 'failed',
      error: isTimeout ? `webhook timed out after ${WEBHOOK_TIMEOUT_MS}ms` : String(err),
    };
  }
}

/**
 * hook 规则的出站 webhook 处理器：POST 事件摘要到外部系统。
 * 协议白名单、超时、签名等边界全在 {@link postJson}——这里只定载荷形状。
 */
export async function runWebhook(
  rule: HookRule,
  summary: EventSummary,
  fetchImpl: typeof fetch = fetch,
): Promise<WebhookResult> {
  const handler = rule.handler;
  if (handler.type !== 'webhook') {
    return { ok: false, status: 'failed', error: `rule ${rule.id} is not a webhook handler` };
  }
  return postJson(handler.url, handler.secret, summary, fetchImpl);
}

/**
 * multipart/form-data 出站 POST：与 postJson 同边界（协议白名单/5s 超时/截断/
 * 业务码探测），供需要二进制字段的平台接口（企微 upload_media）——postJson 是
 * JSON 专用边界，不在它身上叠 multipart 分支。
 */
export async function postMultipart(
  rawUrl: string,
  fields: Record<string, string>,
  file: { name: string; filename: string; contentType: string; data: Buffer },
  fetchImpl: typeof fetch = fetch,
  codeProbe?: (bodyText: string) => string | null,
  extraHeaders?: Record<string, string>,
): Promise<WebhookResult> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return { ok: false, status: 'failed', error: `invalid url: ${rawUrl}` };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, status: 'failed', error: `unsupported protocol: ${url.protocol}` };
  }

  const boundary = `----weave${randomUUID().replace(/-/g, '')}`;
  const parts: Buffer[] = [];
  for (const [name, value] of Object.entries(fields)) {
    parts.push(
      Buffer.from(
        `--${boundary}\r\ncontent-disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
      ),
    );
  }
  parts.push(
    Buffer.from(
      `--${boundary}\r\ncontent-disposition: form-data; name="${file.name}"; filename="${file.filename}"\r\ncontent-type: ${file.contentType}\r\n\r\n`,
    ),
    file.data,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  );

  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'content-type': `multipart/form-data; boundary=${boundary}`,
        'user-agent': 'weave-daemon',
        ...extraHeaders,
      },
      body: Buffer.concat(parts),
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
    });
    const text = (await res.text()).slice(0, RESPONSE_TRUNCATE);
    if (res.ok) {
      const probe = codeProbe?.(text);
      if (probe) return { ok: false, status: 'failed', error: probe, output: text };
      return { ok: true, status: 'succeeded', output: text || `HTTP ${res.status}` };
    }
    return { ok: false, status: 'failed', error: `HTTP ${res.status}`, output: text };
  } catch (err) {
    const isTimeout = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
    return {
      ok: false,
      status: isTimeout ? 'timeout' : 'failed',
      error: isTimeout ? `webhook timed out after ${WEBHOOK_TIMEOUT_MS}ms` : String(err),
    };
  }
}
