/**
 * Daemon API client 基座：前缀、fetch 包装、错误取文，外加两枚连接层端点。
 * 各域文件（lib/api/ 下其余文件）只经 apiFetch / 裸 fetch 访问 daemon。
 */

import { markUnauthorized } from '../auth';
import { bootRequests } from '../boot-requests';

/** daemon API 前缀：dev 由 vite 代理剥离，prod 由 daemon 自剥（web 侧只此一处）。 */
export const API_BASE = '/api';

export class ApiError extends Error {
  status: number;
  code?: string;
  data?: unknown;

  constructor(message: string, status: number, code?: string, data?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.data = data;
  }
}

async function errorOf(res: Response): Promise<ApiError> {
  const text = await res.text();
  try {
    const parsed = JSON.parse(text) as {
      error?: unknown;
      message?: unknown;
      code?: unknown;
      retryAfterSeconds?: unknown;
      httpStatus?: unknown;
    };
    const errObj =
      parsed.error && typeof parsed.error === 'object'
        ? (parsed.error as { code?: unknown; message?: unknown; httpStatus?: unknown; retryAfterSeconds?: unknown })
        : null;
    const message =
      typeof parsed.error === 'string' && parsed.error
        ? parsed.error
        : typeof parsed.message === 'string' && parsed.message
          ? parsed.message
          : typeof errObj?.message === 'string' && errObj.message
            ? errObj.message
            : text || String(res.status);
    const code =
      typeof parsed.code === 'string'
        ? parsed.code
        : typeof errObj?.code === 'string'
          ? errObj.code
          : undefined;
    const retryAfterSeconds =
      typeof parsed.retryAfterSeconds === 'number'
        ? parsed.retryAfterSeconds
        : typeof errObj?.retryAfterSeconds === 'number'
          ? errObj.retryAfterSeconds
          : undefined;
    const httpStatus =
      typeof parsed.httpStatus === 'number'
        ? parsed.httpStatus
        : typeof errObj?.httpStatus === 'number'
          ? errObj.httpStatus
          : res.status;
    return new ApiError(message, res.status, code, { code, httpStatus, retryAfterSeconds });
  } catch {
    return new ApiError(text ? `${res.status} ${text}` : String(res.status), res.status);
  }
}

export async function apiFetch<T>(path: string, init?: RequestInit): Promise<T> {
  bootRequests.start();
  try {
    const res = await fetch(`${API_BASE}${path}`, {
      ...init,
      headers: {
        'content-type': 'application/json',
        ...init?.headers,
      },
    });
    bootRequests.settle();
    if (res.status === 401) {
      // 会话失效/未登录：置匿名 → App 随即渲染登录页；错误照抛（调用方仍可读文案）。
      markUnauthorized();
      throw await errorOf(res);
    }
    if (!res.ok) throw await errorOf(res);
    if (!(res.headers.get('content-type') ?? '').includes('json')) {
      throw new Error(`服务端响应异常（${res.status}），请确认 daemon 已更新并重启`);
    }
    return (await res.json()) as T;
  } catch (e) {
    // 网络层炸掉（fetch reject）也是一格响应，不计会永远差一格
    bootRequests.settle();
    throw e;
  }
}

/** 错误信息取 daemon 的 {error|message} 字段；非 JSON / 无字段回落状态码+原文。 */
export async function errorText(res: Response): Promise<string> {
  const body = await res.text();
  try {
    const parsed = JSON.parse(body) as { error?: unknown; message?: unknown };
    if (typeof parsed.error === 'string' && parsed.error) return parsed.error;
    if (typeof parsed.message === 'string' && parsed.message) return parsed.message;
  } catch {
    // 非 JSON 错误体（代理/网络层）→ 保留状态码前缀
  }
  return body ? `${res.status} ${body}` : String(res.status);
}

/** 仪表盘挂载时让服务端重推一次快照（空载荷；数据本身仍走 SSE）。 */
export const refreshDashboard = (): Promise<{ ok: boolean }> =>
  apiFetch('/dashboard/refresh', { method: 'POST' });

/** Runtime Host 生命周期动作（stop 置手停闸抑制自愈；start/restart 走 ensureHost）。 */
export const runtimeHostAction = (action: 'stop' | 'start' | 'restart'): Promise<{ ok: boolean; action: string; connected: boolean }> =>
  apiFetch(`/runtime/host/${action}`, { method: 'POST' });

/** Runtime Host 连接真值 + 转换态（卡片状态机的唯一真源；实时变化走 runtime.host 帧）。 */
export const runtimeHostStatus = (): Promise<{
  connected: boolean;
  phase: 'idle' | 'starting' | 'stopping' | 'restarting';
}> => apiFetch('/runtime/host');

/** 事件流地址；`since` = 上次收到的帧 id，服务端据此补发断流期间漏掉的帧。
 *  `sessionIds` = 逐会话订阅（可多个）：该连接只发这些会话的 hook 帧。 */
export const eventsUrl = (since: string | null = null, sessionIds?: string[]): string => {
  const params = new URLSearchParams();
  if (since !== null) params.set('since', since);
  for (const sid of sessionIds ?? []) params.append('sessionId', sid);
  const qs = params.toString();
  return qs === '' ? `${API_BASE}/events` : `${API_BASE}/events?${qs}`;
};
