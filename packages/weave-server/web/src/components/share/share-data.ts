import type {
  Harness,
  HarnessCompaction,
  HarnessLifecycle,
} from '@weavecode/core/harness';
import type { HookEventRow } from '@/lib/api';
import { errorText } from '@/lib/action-feedback';

/** 访客面错误：guestError 携带 404 原因（not-found / revoked），其余原样。 */
export class GuestError extends Error {
  constructor(
    readonly status: number,
    readonly reason: string | null,
  ) {
    super(reason ?? String(status));
  }
}

export interface ShareMeta {
  shareId: string;
  title: string;
  projectName: string | null;
  authenticated: boolean;
}

export interface ShareSessionState {
  payload: ShareSessionPayload;
  hasMore: boolean;
}

export interface ShareSessionPayload {
  session: {
    sessionId: string;
    title: string | null;
    harness: Harness | null;
    /** 会话 harness 的生命周期/压缩表（服务端派生下发；访客页无 dashboard 凭据）。 */
    lifecycle: HarnessLifecycle | null;
    compaction: HarnessCompaction | null;
    projectName: string | null;
    projectId: number | null;
    lastSeenAt: string;
    createdAt: string;
    /** 回合开合服务端基线（主对话同源）；null = 判不动（旧 daemon），回事件推断。 */
    turnOpen: boolean | null;
    webInstanceId: string | null;
  } | null;
  events: HookEventRow[];
  narration: ReadonlyArray<{ at: string | null; text: string }> | null;
  /** 生成中滚动带素材：最近的不分类型事件行（工具调用/通知都有）—— Stall 计时
   *  与活动摘要的判据源。旧 daemon 缺席 = 退化纯脉动。 */
  live?: HookEventRow[];
}

/** 慢速刷新间隔：会话行/旁白是转录派生面（SSE hook 帧覆盖不了），顺带兜底
 *  cookie 滑动续期；新事件本体由 SSE 即推即收。 */
export const REFRESH_MS = 60_000;
/** 生成中停滞计时显示门槛：持续 15s 没有新活动才亮「已等待」（用户裁决，像
 *  宿主的等待计数——频繁活动时不显，活动一停 15s 起算）。 */
export const STALL_SHOW_AFTER_S = 15;

/** 访客面 invalidate 桥：ShareView 的访客 SSE 收到失效帧后按 key 派发的 window
 *  事件名（访客面不走 @/lib/sse 的全局客户端——那条连 /events、要 dashboard 凭据）。 */
export const SHARE_INVALIDATE_PREFIX = 'weave:share-invalidate:';
export const NAME_KEY = 'weave:share-name';
/** 分享口令的本机记住（按 shareId 分存，验证成功才写）：访客重进免输。
 *  浏览器密码管理器照常可存（表单已语义化标记），两层记忆互不依赖。 */
export const PASS_KEY_PREFIX = 'weave:share-pass:';

export function randomGuestName(): string {
  return `访客${Math.floor(1000 + Math.random() * 9000)}`;
}

export function storedName(): string {
  try {
    return localStorage.getItem(NAME_KEY) ?? '';
  } catch {
    return '';
  }
}

/** 访客面 fetch：不带 /api 前缀的 markUnauthorized 语义（401 = 访客凭据过期，
 *  回密码门而不是主应用登录页）。 */
export async function guestFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: { 'content-type': 'application/json', ...init?.headers },
  });
  if (!res.ok) {
    const parsed = await res
      .json()
      .catch(() => null)
      .then((b) => (b && typeof b === 'object' ? (b as { error?: unknown }) : null));
    const reason = typeof parsed?.error === 'string' ? parsed.error : null;
    throw new GuestError(res.status, reason);
  }
  return (await res.json()) as T;
}

export function guestErrorText(e: unknown): string {
  if (e instanceof GuestError) return e.message;
  return errorText(e);
}
