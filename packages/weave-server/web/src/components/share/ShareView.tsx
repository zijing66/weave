import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronUp, Eraser, Eye, MessageSquare, MonitorCog, Moon, SquareTerminal, Sun } from 'lucide-react';
import { AssistantMarkdown } from '@/components/ui/assistant-markdown';
import { TerminalView } from '@/components/TerminalView';
import { Tooltip } from '@/components/ui/tooltip';
import { WeaveMark } from '@/components/WeaveLogo';
import { setThemePreference, useTheme, useThemePreference } from '@/lib/theme';
import { useIsCoarsePointer } from '@/lib/use-media-query';
import { promptOf, turnSummaryOf, formatStamp, summarizeEvent } from '@/lib/hook-payload';
import { HARNESS_LIFECYCLE } from '@weavecode/core/harness';
import { danmakuStyleOf } from '@/components/share/DanmakuOverlay';
import { Skeleton } from '@/components/ui/skeleton';
import { API_BASE } from '@/lib/api';
import { conversationOf, imageMarkerSegments, withNarration } from '@/components/tasks/conv-model';
import { convUnits, NarrationStack } from '@/components/tasks/conv-stack';
import { Collapsible, ImageLightbox } from '@/components/tasks/conv-widgets';
import { isImageUpload } from '@/components/tasks/attach';
import type { HookEventRow, ShareDanmakuRow, UploadFile } from '@/lib/api';
import { errorText } from '@/lib/action-feedback';
import { useT } from '@/i18n/I18nProvider';

/**
 * 会话只读分享访客页（/share/:id）：独立于 dashboard 登录门——凭据是 share
 * cookie（服务端 share-auth 签发、滑动续期）。数据只从 /share/:id/* 取
 * （meta → 密码门 → session + events 增量轮询）；轮询本身就是观看心跳
 * （拉取即 touchViewer + cookie 续期一拍），断拍 = TTL 到期回密码门。
 */

/** 访客面错误：guestError 携带 404 原因（not-found / revoked），其余原样。 */
class GuestError extends Error {
  constructor(
    readonly status: number,
    readonly reason: string | null,
  ) {
    super(reason ?? String(status));
  }
}

interface ShareMeta {
  shareId: string;
  title: string;
  projectName: string | null;
  authenticated: boolean;
}

interface ShareSessionPayload {
  session: {
    sessionId: string;
    title: string | null;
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
const REFRESH_MS = 60_000;
/** 生成中停滞计时显示门槛：持续 15s 没有新活动才亮「已等待」（用户裁决，像
 *  claude 的等待计数——频繁活动时不显，活动一停 15s 起算）。 */
const STALL_SHOW_AFTER_S = 15;

// ---- 访客对话缓存（IndexedDB 分块，机制对齐主对话 conv-model 的缓存）----
// 重开访客页先拿缓存即时出画，服务端那一拍按 eventId 对账续接——省掉每次
// 进页都白等首轮拉取。**不自动清**：用户右上角点「清理消息历史」才整块删。
// 访客形状简单（只有事件行），单独一份小实现，不引主对话的 ConvEntry 模型。

const SHARE_CONV_CHUNK_MAX = 120;
const SHARE_CONV_DB = 'weave-share-conv-cache';
const SHARE_CONV_STORE = 'chunks';

interface ShareConvChunk {
  events: HookEventRow[];
}

let shareDbPromise: Promise<IDBDatabase | null> | null = null;
function shareConvDb(): Promise<IDBDatabase | null> {
  shareDbPromise ??= new Promise((resolve) => {
    try {
      if (typeof indexedDB === 'undefined') return resolve(null);
      const req = indexedDB.open(SHARE_CONV_DB, 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(SHARE_CONV_STORE)) req.result.createObjectStore(SHARE_CONV_STORE);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return shareDbPromise;
}

function readShareConvCache(): Promise<HookEventRow[] | null> {
  return shareConvDb().then((db) => {
    if (!db) return null;
    return new Promise<HookEventRow[] | null>((resolve) => {
      try {
        const tx = db.transaction(SHARE_CONV_STORE, 'readonly');
        const req = tx.objectStore(SHARE_CONV_STORE).getAll() as IDBRequest<ShareConvChunk[]>;
        req.onsuccess = () => {
          const out: HookEventRow[] = [];
          const seen = new Set<number>();
          for (const chunk of req.result ?? []) {
            for (const e of chunk.events ?? []) {
              if (seen.has(e.id)) continue;
              seen.add(e.id);
              out.push(e);
            }
          }
          resolve(out.length > 0 ? out : null);
        };
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  });
}

function writeShareConvCache(shareId: string, events: readonly HookEventRow[]): void {
  void shareConvDb().then((db) => {
    if (!db || events.length === 0) return;
    try {
      const tx = db.transaction(SHARE_CONV_STORE, 'readwrite');
      const store = tx.objectStore(SHARE_CONV_STORE);
      // 切块：以事件 id 为段界（块键 = 段尾 id）；不自动清——手动清理才删
      let cur: HookEventRow[] = [];
      let curTail = 0;
      const flush = (): void => {
        if (cur.length === 0) return;
        store.put({ events: cur }, `${shareId}|${curTail}`);
        cur = [];
      };
      for (const e of events) {
        cur.push(e);
        if (e.id > 0) {
          curTail = e.id;
          if (cur.length >= SHARE_CONV_CHUNK_MAX) flush();
        }
      }
      flush();
      tx.commit();
    } catch {
      // 缓存是加速，不是功能
    }
  });
}

/** 手动清理（访客页右上角）：该分享的全部缓存块整删。 */
function clearShareConvCache(shareId: string): void {
  void shareConvDb().then((db) => {
    if (!db) return;
    try {
      const tx = db.transaction(SHARE_CONV_STORE, 'readwrite');
      const store = tx.objectStore(SHARE_CONV_STORE);
      const keys = store.getAllKeys();
      keys.onsuccess = () => {
        for (const k of keys.result ?? []) {
          if (String(k).startsWith(`${shareId}|`)) store.delete(k);
        }
      };
      tx.commit();
    } catch {
      // 缓存是加速，不是功能
    }
  });
}

/** 访客面 fetch：不带 /api 前缀的 markUnauthorized 语义（401 = 访客凭据过期，
 *  回密码门而不是主应用登录页）。 */
async function guestFetch<T>(path: string, init?: RequestInit): Promise<T> {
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

function guestErrorText(e: unknown): string {
  if (e instanceof GuestError) return e.message;
  return errorText(e);
}

export function ShareView({ shareId }: { shareId: string }) {
  const t = useT();
  const [meta, setMeta] = useState<ShareMeta | null>(null);
  const [notFound, setNotFound] = useState<null | 'not-found' | 'revoked'>(null);
  const [password, setPassword] = useState(() => {
    // 本机记住的口令预填（验证成功过才落账）：进页即可直接点「进入」。
    try {
      return localStorage.getItem(PASS_KEY_PREFIX + shareId) ?? '';
    } catch {
      return '';
    }
  });
  const [loginError, setLoginError] = useState<string | null>(null);
  const [loggingIn, setLoggingIn] = useState(false);
  const [payload, setPayload] = useState<ShareSessionPayload | null>(null);
  const [tab, setTab] = useState<'chat' | 'terminal'>('chat');
  const lastId = useRef(0);
  const themePref = useThemePreference();
  // 弹幕配色看**解析后的实际主题**——themePref 是偏好（auto 跟系统），auto +
  // 系统浅色时按偏好判会算成深色页、胶囊发白（实测）。
  const themeActual = useTheme();
  const [name, setName] = useState(storedName);

  const loadMeta = useCallback(() => {
    void guestFetch<ShareMeta>(`/api/share/${shareId}/meta`)
      .then((m) => setMeta(m))
      .catch((e: unknown) => {
        if (e instanceof GuestError && e.status === 404) {
          setNotFound(e.reason === 'Share revoked' ? 'revoked' : 'not-found');
        }
      });
  }, [shareId]);

  useEffect(loadMeta, [loadMeta]);

  // 主题与界面缩放的首拍兜底：index.html 的内联脚本同源规则只对 dashboard 生效
  // 场景写死过（theme 内联有、fontScale 内联也在），但访客页直链进来若存储有值
  // 而 React 侧没触发 apply（theme 内联已落 data-theme，zoom 内联也已落）——真正
  // 缺的是 theme.ts/font-scale.ts 模块从未被 import 时的 apply 副作用。ShareView
  // 引了 theme 模块（applyTheme 首拍只在 setThemePreference 时跑），auto 跟系统
  // 的监听在模块 import 时即挂上，这里只需保证 zoom 落上（font-scale 模块 import
  // 有副作用，直接引它即可）。
  useEffect(() => {
    void import('@/lib/font-scale');
  }, []);

  // 窗口标题带会话名（访客多开几个分享 tab 时分得清）；卸载恢复默认。
  useEffect(() => {
    const prev = document.title;
    document.title = meta ? `Weave · ${meta.title} 分享` : 'Weave · 会话分享';
    return () => {
      document.title = prev;
    };
  }, [meta?.title]);

  const login = useCallback(async () => {
    setLoggingIn(true);
    setLoginError(null);
    try {
      await guestFetch(`/api/share/${shareId}/login`, {
        method: 'POST',
        body: JSON.stringify({ password }),
      });
      // 本机记住口令（写失败不影响登录）：下次进页预填。
      try {
        localStorage.setItem(PASS_KEY_PREFIX + shareId, password);
      } catch {
        // 隐私模式写不进
      }
      setPassword('');
      // 名字登记：没存过就随机分配一枚并落盘（可改名）
      if (!storedName()) {
        const n = randomGuestName();
        setName(n);
        try {
          localStorage.setItem(NAME_KEY, n);
        } catch {
          // 隐私模式写不进
        }
      }
      setMeta((m) => (m ? { ...m, authenticated: true } : m));
    } catch (e) {
      setLoginError(guestErrorText(e));
    }
    setLoggingIn(false);
  }, [shareId, password]);

  // 数据面：**访客单开 SSE**（/share/:id/events，服务端按该分享会话过滤 hook
  // 帧，凭据 = share cookie）推新事件，断线浏览器自带重连 + since 补发；再挂
  // 一条 60s 慢速刷新拉会话行/旁白（转录派生面 hook 帧覆盖不了，顺带兜底判活
  // 与 cookie 滑动续期——观众账由服务端 SSE 连接自己摸）。401 回密码门。
  // 缓存：进页先读 IndexedDB 即时出画，SSE/刷新按 id 去重并入；落盘 2s 节流。
  // 翻页：首拍只有近 10 条，滚动到顶向上取更早（?before=<最老 id>），到分享
  // 下限为止（hasMore=false 停）。
  const cacheTimer = useRef<number | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const absorbEvents = useCallback(
    (events: readonly HookEventRow[], opts: { replace?: boolean } = {}): void => {
      if (events.length === 0 && !opts.replace) return;
      setPayload((prev) => {
        if (prev === null || opts.replace) {
          return { ...(prev ?? { session: null, narration: null }), events: [...events] };
        }
        // 按 id 排序合并：SSE 补帧与慢轮询批可能带着**中间缺口**的行
        //（after 游标各头各拉），追加到尾部会把缺的永远留在缺口里
        const seen = new Set(prev.events.map((e) => e.id));
        const fresh = events.filter((e) => !seen.has(e.id));
        if (fresh.length === 0) return prev;
        return {
          ...prev,
          events: [...prev.events, ...fresh].sort((a, b) => a.id - b.id),
        };
      });
      const fresh = events.filter((e) => e.id > lastId.current);
      for (const e of fresh) lastId.current = Math.max(lastId.current, e.id);
      if (fresh.length > 0 && cacheTimer.current === null) {
        cacheTimer.current = window.setTimeout(() => {
          cacheTimer.current = null;
          setPayload((cur) => {
            if (cur && cur.events.length > 0) writeShareConvCache(shareId, cur.events);
            return cur;
          });
        }, 2_000);
      }
    },
    [shareId],
  );
  useEffect(() => {
    if (meta === null || !meta.authenticated) return;
    let alive = true;
    let stopped = false;
    // 首拍拉取：近 10 条 + 会话行 + 旁白（SSE 只推 hook 事件，覆盖不了这些）
    const refresh = async (): Promise<void> => {
      try {
        const after = lastId.current > 0 ? `?after=${lastId.current}` : '';
        const data = await guestFetch<ShareSessionPayload & { hasMore?: boolean }>(`/api/share/${shareId}/session${after}`);
        if (stopped) return;
        // 首拍（无 after）带翻页判据：10 条之外还有历史 → 可向上翻
        if (after === '') setHasMore(data.hasMore === true);
        setPayload((prev) => {
          // narration 内容没变就不换引用（旁白每拍重算会触发全链重渲染 → 气泡闪动）
          const nextNarration =
            data.narration != null &&
            prev?.narration != null &&
            data.narration.length === prev.narration.length
              ? prev.narration
              : data.narration;
          return prev === null || prev.events.length === 0
            ? { ...data, narration: nextNarration }
            : {
                session: data.session ?? prev.session,
                events: [...prev.events, ...data.events.filter((e) => !prev.events.some((p) => p.id === e.id))],
                narration: nextNarration,
              };
        });
        for (const e of data.events) lastId.current = Math.max(lastId.current, e.id);
        if (data.events.length > 0 && cacheTimer.current === null) {
          cacheTimer.current = window.setTimeout(() => {
            cacheTimer.current = null;
            setPayload((cur) => {
              if (cur && cur.events.length > 0) writeShareConvCache(shareId, cur.events);
              return cur;
            });
          }, 2_000);
        }
      } catch (e) {
        if (e instanceof GuestError && e.status === 401) {
          setMeta((m) => (m ? { ...m, authenticated: false } : m));
          setPayload(null);
          lastId.current = 0;
        }
      }
    };
    void refresh();
    const refreshTimer = setInterval(() => void refresh(), REFRESH_MS);
    // 访客 SSE：hook 事件帧（带 eventId）即推即收；invalidate 全局键照发（弹幕
    // POST 落库即广播）——按 key 派发给本窗的失效订阅（DanmakuBar 的拉增量）。
    // 401 顶掉 → 回密码门
    let source: EventSource | null = null;
    let since: string | null = null;
    const connect = (): void => {
      source = new EventSource(`/api/share/${shareId}/events${since ? `?since=${encodeURIComponent(since)}` : ''}`);
      source.onmessage = (ev) => {
        if (ev.lastEventId) since = ev.lastEventId;
        try {
          const frame = JSON.parse(ev.data) as { type?: string; kind?: string; eventId?: number; key?: string };
          if (frame.type === 'invalidate' && typeof frame.key === 'string') {
            window.dispatchEvent(new Event(SHARE_INVALIDATE_PREFIX + frame.key));
            return;
          }
          if (frame.type !== 'hook' || typeof frame.eventId !== 'number') return;
          // 补事件行 + 回合开合基线（Stop 帧一到「生成中」即退，不等 60s 慢刷）
          void guestFetch<ShareSessionPayload & { hasMore?: boolean }>(
            `/api/share/${shareId}/session?after=${frame.eventId - 1}`,
          )
            .then((d) => {
              if (stopped) return;
              if (d.events.length > 0) absorbEvents(d.events);
              if (d.session) {
                setPayload((prev) => (prev ? { ...prev, session: d.session } : prev));
              }
            })
            .catch(() => {});
        } catch {
          // 坏帧丢掉
        }
      };
      source.onerror = () => {
        // EventSource 自带重连；401（凭据过期）时复核一次拉取，翻回密码门
        void refresh();
      };
    };
    connect();
    // 进页先读缓存即时出画（服务端那拍已在路上对账）
    void readShareConvCache().then((cached) => {
      if (!alive || !cached) return;
      setPayload((prev) => {
        if (prev && prev.events.length > 0) {
          const seen = new Set(prev.events.map((e) => e.id));
          return { ...prev, events: [...cached.filter((e) => !seen.has(e.id)), ...prev.events] };
        }
        return { session: null, narration: null, events: cached };
      });
    });
    return () => {
      alive = false;
      stopped = true;
      clearInterval(refreshTimer);
      if (cacheTimer.current !== null) window.clearTimeout(cacheTimer.current);
      source?.close();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [meta?.authenticated, shareId]);

  // 向上翻页：拿最老一条之前的 50 条；滚回原位置由调用方持有锚点
  const loadEarlier = useCallback(async (): Promise<void> => {
    const oldest = payload?.events[0]?.id;
    if (oldest == null || loadingEarlier || !hasMore) return;
    setLoadingEarlier(true);
    try {
      const data = await guestFetch<ShareSessionPayload & { hasMore?: boolean }>(
        `/api/share/${shareId}/session?before=${oldest}`,
      );
      setPayload((prev) => {
        if (!prev) return prev;
        const seen = new Set(prev.events.map((e) => e.id));
        return { ...prev, events: [...data.events.filter((e) => !seen.has(e.id)), ...prev.events] };
      });
      setHasMore(data.hasMore === true);
      // 翻页批次也进缓存
      if (data.events.length > 0) writeShareConvCache(shareId, data.events);
    } catch {
      // 翻页失败静默，下一拍轮询照常
    }
    setLoadingEarlier(false);
  }, [payload, shareId, loadingEarlier, hasMore]);

  // 清理消息历史（右上角手动）：缓存整删 + 当前 payload 只留最近 10 条
  const clearHistory = useCallback((): void => {
    clearShareConvCache(shareId);
    setPayload((prev) => (prev ? { ...prev, events: prev.events.slice(-10) } : prev));
  }, [shareId]);

  if (notFound) {
    return (
      <GuestShell card>
        <div className="flex flex-col items-center gap-2 text-center">
          <Eye className="h-5 w-5 text-neutral-600" />
          <p className="text-sm text-neutral-300">{t(notFound === 'revoked' ? 'share.guestRevoked' : 'share.guestNotFound')}</p>
        </div>
      </GuestShell>
    );
  }
  if (meta === null) {
    return (
      <GuestShell card>
        <div className="flex flex-col items-center gap-3" role="status" aria-label={t('share.guestLoading')}>
          <WeaveMark className="h-6 w-auto animate-pulse text-neutral-400" />
          <p className="text-xs text-neutral-500">{t('share.guestLoading')}</p>
        </div>
      </GuestShell>
    );
  }
  if (!meta.authenticated) {
    return (
      <GuestShell card>
        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (password) void login();
          }}
        >
          <div className="flex flex-col items-center gap-1 text-center">
            <div className="flex items-center gap-2 text-sm font-medium text-neutral-200">
              <Eye className="h-4 w-4 text-sky-400" />
              <span>{meta.title}</span>
            </div>
            {meta.projectName && <span className="text-xs text-neutral-500">{meta.projectName}</span>}
          </div>
          {/* 凭据身份标记：hidden username（固定值）让浏览器把分享口令存成 origin 下
              与 dashboard 登录密码并行的第二条凭据（同 origin 消歧键 = username）；
              name 独立命名空间，不与登录页共用。 */}
          <input type="text" hidden readOnly value={`share:${shareId}`} autoComplete="username" />
          <input
            type="password"
            name="weaveSharePassphrase"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder={t('share.guestPasswordPlaceholder')}
            className="w-full rounded-lg border border-neutral-800 bg-neutral-950 px-3 py-2 text-center text-sm text-neutral-200 placeholder:text-neutral-600 outline-none focus:border-neutral-600"
            autoFocus
          />
          {loginError && <p className="text-xs text-rose-400">{loginError}</p>}
          <button
            type="submit"
            disabled={loggingIn || !password}
            className="w-full rounded-lg bg-neutral-200 px-3 py-2 text-sm font-medium text-neutral-900 transition-colors hover:bg-neutral-100 disabled:opacity-50"
          >
            {t('share.guestEnter')}
          </button>
        </form>
      </GuestShell>
    );
  }

  const session = payload?.session ?? null;
  // h-full 不用 h-dvh：根 zoom 下视口单位被二次放大（125% 时整页溢出 25%，
  // 终端屏下被截）——html/body/#root 已钉 100%（index.css），百分比链不溢出。
  return (
    <div className="flex h-full flex-col bg-neutral-950 text-neutral-200">
      <header className="flex shrink-0 items-center gap-2 border-b border-edge/[0.08] px-3 py-2">
        <Eye className="h-4 w-4 shrink-0 text-sky-400" />
        <span className="min-w-0 truncate text-sm font-medium">{meta.title}</span>
        {meta.projectName && <span className="shrink-0 text-xs text-neutral-500">{meta.projectName}</span>}
        <span className="ml-auto shrink-0 text-[10px] text-neutral-600">{t('share.guestReadonly')}</span>
        {/* 三态循环（dark→light→auto）与 dashboard 顶栏同款；偏好同 key 互通 */}
        <Tooltip label={themePref === 'dark' ? t('app.themeDark') : themePref === 'light' ? t('app.themeLight') : t('app.themeAuto')} side="bottom">
          <button
            type="button"
            onClick={() => setThemePreference(themePref === 'dark' ? 'light' : themePref === 'light' ? 'auto' : 'dark')}
            className="rounded p-1 text-neutral-500 transition-colors hover:bg-neutral-800/60 hover:text-neutral-200"
            aria-label={themePref === 'dark' ? t('app.themeDark') : themePref === 'light' ? t('app.themeLight') : t('app.themeAuto')}
          >
            {themePref === 'light' ? <Sun className="h-3.5 w-3.5" /> : themePref === 'dark' ? <Moon className="h-3.5 w-3.5" /> : <MonitorCog className="h-3.5 w-3.5" />}
          </button>
        </Tooltip>
      </header>
      <div className="flex shrink-0 items-center gap-1 border-b border-edge/[0.08] px-3 py-1.5">
        <TabButton active={tab === 'chat'} onClick={() => setTab('chat')} icon={<MessageSquare className="h-3 w-3" />}>
          {t('share.tabChat')}
        </TabButton>
        <TabButton
          active={tab === 'terminal'}
          onClick={() => setTab('terminal')}
          icon={<SquareTerminal className="h-3 w-3" />}
          disabled={!session?.webInstanceId}
        >
          {t('share.tabTerminal')}
        </TabButton>
        {/* 手动清理消息历史（IndexedDB 缓存不自动清——用户裁决）：只清本分享 */}
        <Tooltip label={t('share.clearHistory')} className="ml-auto">
          <button
            type="button"
            onClick={clearHistory}
            className="rounded p-1 text-neutral-500 transition-colors hover:bg-neutral-800/60 hover:text-neutral-200"
            aria-label={t('share.clearHistory')}
          >
            <Eraser className="h-3.5 w-3.5" />
          </button>
        </Tooltip>
      </div>
      <main
        className="min-h-0 flex-1 overflow-y-auto"
        onScroll={(e) => {
          // 滚到顶且还有更早历史 → 向上翻页（翻到分享指定的消息范围为止）
          const el = e.currentTarget;
          if (tab === 'chat' && el.scrollTop < 24 && hasMore && !loadingEarlier) void loadEarlier();
        }}
      >
        {tab === 'chat' ? (
          <ConversationView
            events={payload?.events ?? []}
            narration={payload?.narration ?? null}
            running={payload?.session?.turnOpen != null ? payload.session.turnOpen : turnRunning(payload?.events ?? [])}
            sessionId={session?.sessionId ?? ''}
            shareId={shareId}
            loading={payload === null ? null : (payload.events.length > 0 || !!payload.session)}
            live={payload?.live}
          />
        ) : session?.webInstanceId ? (
          <TerminalView instanceId={session.webInstanceId} interactive={false} />
        ) : null}
      </main>
      <DanmakuBar shareId={shareId} name={name} onName={setName} light={themeActual === 'light'} />
    </div>
  );
}

// ---- 弹幕（访客可发；名字登记 localStorage 持久，随机分配可改） ----

/** 弹幕飞行时长（与 .share-danmaku-fly 的 animationDuration 一致）：超时强摘兜底——
 *  条目被挤出渲染窗时 DOM 卸载、animationend 永不触发，没有超时就会滞留 state、
 *  之后又滑回渲染窗动画重播（「循环乱飞」）。 */
const DANMAKU_FLY_MS = 12_000;
/** 访客面 invalidate 桥：ShareView 的访客 SSE 收到失效帧后按 key 派发的 window
 *  事件名（访客面不走 @/lib/sse 的全局客户端——那条连 /events、要 dashboard 凭据）。 */
const SHARE_INVALIDATE_PREFIX = 'weave:share-invalidate:';
const NAME_KEY = 'weave:share-name';
/** 分享口令的本机记住（按 shareId 分存，验证成功才写）：访客重进免输。
 *  浏览器密码管理器照常可存（表单已语义化标记），两层记忆互不依赖。 */
const PASS_KEY_PREFIX = 'weave:share-pass:';
/** 弹幕历史与拉取游标落 IndexedDB（刷新不丢）：一行一分享（rows + 游标）。
 *  服务端账 24h 滚动，本地历史按同一 TTL 清理（读/写/开库各扫一遍）——
 *  列表不按条数截断，过期行与过期分享记录自动删，存储不会无限增长。 */
const DANMAKU_DB = 'weave-share-danmaku';
const DANMAKU_STORE = 'history';
const DANMAKU_TTL_MS = 24 * 60 * 60_000;

interface DanmakuHistoryRow {
  rows: ShareDanmakuRow[];
  /** 记账时的服务端游标纪元：daemon 重启即换——换纪元 = 本地历史作废重拉。 */
  epoch: string;
}

function danmakuFresh(d: ShareDanmakuRow, cutoff: number): boolean {
  return (Date.parse(d.at) || 0) >= cutoff;
}

/** 开库顺手清过期分享记录（整条记录的行都超 TTL 即删）。 */
function pruneDanmakuHistory(db: IDBDatabase): void {
  try {
    const cutoff = Date.now() - DANMAKU_TTL_MS;
    const store = db.transaction(DANMAKU_STORE, 'readwrite').objectStore(DANMAKU_STORE);
    const req = store.openCursor();
    req.onsuccess = () => {
      const cur = req.result;
      if (!cur) return;
      const rec = cur.value as DanmakuHistoryRow | undefined;
      const newest = (rec?.rows ?? []).reduce((m, d) => Math.max(m, Date.parse(d.at) || 0), 0);
      if (newest < cutoff) cur.delete();
      cur.continue();
    };
  } catch {
    // 清理失败不打扰主面
  }
}

let danmakuDbPromise: Promise<IDBDatabase | null> | null = null;
function danmakuDb(): Promise<IDBDatabase | null> {
  danmakuDbPromise ??= new Promise((resolve) => {
    try {
      if (typeof indexedDB === 'undefined') return resolve(null);
      const req = indexedDB.open(DANMAKU_DB, 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(DANMAKU_STORE)) req.result.createObjectStore(DANMAKU_STORE);
      };
      req.onsuccess = () => {
        resolve(req.result);
        pruneDanmakuHistory(req.result);
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return danmakuDbPromise;
}

/** 读该分享的本地弹幕历史（异步；形状闸过滤旧形状行；纪元由调用方比对）。 */
function readHistory(shareId: string): Promise<DanmakuHistoryRow | null> {
  return danmakuDb().then(
    (db) =>
      new Promise<DanmakuHistoryRow | null>((resolve) => {
        if (!db) return resolve(null);
        try {
          const req = db.transaction(DANMAKU_STORE, 'readonly').objectStore(DANMAKU_STORE).get(shareId) as IDBRequest<
            DanmakuHistoryRow | undefined
          >;
          req.onsuccess = () => {
            const parsed = req.result?.rows;
            if (!Array.isArray(parsed)) return resolve(null);
            const cutoff = Date.now() - DANMAKU_TTL_MS;
            const rows = parsed.filter(
              (d): d is ShareDanmakuRow =>
                d != null &&
                typeof d === 'object' &&
                Number.isFinite((d as ShareDanmakuRow).seq) &&
                typeof (d as ShareDanmakuRow).at === 'string' &&
                danmakuFresh(d as ShareDanmakuRow, cutoff),
            );
            resolve({ rows, epoch: req.result?.epoch ?? '' });
          };
          req.onerror = () => resolve(null);
        } catch {
          resolve(null);
        }
      }),
  );
}

function writeHistory(shareId: string, rows: ShareDanmakuRow[], epoch: string): void {
  const cutoff = Date.now() - DANMAKU_TTL_MS;
  const kept = rows.filter((d) => danmakuFresh(d, cutoff));
  void danmakuDb().then((db) => {
    if (!db) return;
    try {
      const store = db.transaction(DANMAKU_STORE, 'readwrite').objectStore(DANMAKU_STORE);
      store.put({ rows: kept, epoch } satisfies DanmakuHistoryRow, shareId);
    } catch {
      // 存不进就只在内存里活
    }
  });
}

function randomGuestName(): string {
  return `访客${Math.floor(1000 + Math.random() * 9000)}`;
}

function storedName(): string {
  try {
    return localStorage.getItem(NAME_KEY) ?? '';
  } catch {
    return '';
  }
}

function DanmakuBar({ shareId, name, onName, light }: { shareId: string; name: string; onName: (n: string) => void; light: boolean }) {
  const t = useT();
  const [editingName, setEditingName] = useState(false);
  const [text, setText] = useState('');
  // flying：待发射的弹幕（横飞动画进行中）；history：本地历史（IndexedDB，
  // 刷新不丢——服务端账 10 分钟滚动，本地是长账）。游标 = 本地最大 seq，
  // 服务端只发增量。
  const [flying, setFlying] = useState<Array<{ row: ShareDanmakuRow; at: number }>>([]);
  const [history, setHistory] = useState<ShareDanmakuRow[]>([]);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [sending, setSending] = useState(false);
  // 已吸收的 seq（同步更新）：并发拉拍重叠、进页游标回卷都靠它挡重——
  // 同一行无论被几拍带回，飞层与历史都只进一次
  const seenRef = useRef<Set<number>>(new Set());
  // 本地历史读完才开拉：否则首拍带着空纪元回全量窗、随后又被本地历史
  // 回卷游标，下一拍整批重拉重飞
  const [historyLoaded, setHistoryLoaded] = useState(false);
  // 抽屉高度（px，拖顶边调）：默认 160、最小 120、最大半个视口
  const [drawerH, setDrawerH] = useState(160);
  const lastSeq = useRef(0);
  // 服务端游标纪元（弹幕行自带）：daemon 重启即换——换纪元 = 本地历史作废重拉
  // （旧 seq 对新账没有意义，否则就会出现「一进页历史又冒出来」的重放）。
  const epochRef = useRef('');
  const drawerRef = useRef<HTMLDivElement | null>(null);
  // 进页先读本地历史（历史即出画），游标从历史最大 seq 起算——首拍只拉增量
  useEffect(() => {
    let alive = true;
    void readHistory(shareId).then((saved) => {
      if (!alive) return;
      if (saved && saved.rows.length > 0) {
        epochRef.current = saved.epoch;
        lastSeq.current = Math.max(...saved.rows.map((d) => d.seq));
        seenRef.current = new Set(saved.rows.map((d) => d.seq));
        setHistory(saved.rows);
      }
      setHistoryLoaded(true);
    });
    return () => {
      alive = false;
    };
  }, [shareId]);
  // 抽屉开着时新弹幕进来 → 钉底（最新在下方可见）
  useEffect(() => {
    if (drawerOpen) drawerRef.current?.scrollTo({ top: drawerRef.current.scrollHeight });
  }, [drawerOpen, history.length]);

  // 拖顶边改抽屉高度：向下拖 = 变高，收尾一次性算好（拖动中只改 state）
  const startResize = useCallback((e: React.PointerEvent) => {
    e.preventDefault();
    const startY = e.clientY;
    const startH = drawerRef.current?.clientHeight ?? 160;
    const maxH = Math.floor(window.innerHeight / 2);
    const onMove = (ev: PointerEvent): void => {
      setDrawerH(Math.max(120, Math.min(maxH, startH + (startY - ev.clientY))));
    };
    const onUp = (): void => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  }, []);

  const absorb = useCallback(
    (rows: ShareDanmakuRow[], opts: { reset?: boolean; src?: string } = {}): void => {
      // 纪元变化（或 reset）= 旧账作废：飞层清掉、历史从这份重记。**不带
      // epochRef 非空前置**——daemon 重启后 seq 归零，新账 seq=1 会被旧纪元的
      // seen/lastSeq 当已见丢弃（实测自己发的弹幕消失）；服务端回了行就是
      // 权威纪元，对不上本地记的一律换账。
      const incomingEpoch = rows[0]?.epoch ?? '';
      const reset = opts.reset === true || (incomingEpoch !== '' && incomingEpoch !== epochRef.current);
      if (reset) {
        epochRef.current = incomingEpoch;
        seenRef.current = new Set();
        const fresh = rows.slice(-6);
        for (const d of fresh) seenRef.current.add(d.seq);
        console.debug('[danmaku] reset', { src: opts.src, epoch: incomingEpoch, n: rows.length });
        setFlying(fresh.map((row) => ({ row, at: Date.now() })));
        const cutoff = Date.now() - DANMAKU_TTL_MS;
        const kept = rows.filter((d) => danmakuFresh(d, cutoff));
        setHistory(kept);
        writeHistory(shareId, kept, incomingEpoch);
        lastSeq.current = rows.length > 0 ? Math.max(...rows.map((d) => d.seq)) : 0;
        return;
      }
      if (rows.length === 0) return;
      const fresh = rows.filter((r) => Number.isFinite(r.seq) && !seenRef.current.has(r.seq));
      console.debug('[danmaku] absorb', {
        src: opts.src ?? 'poll',
        n: rows.length,
        fresh: fresh.length,
        seen: seenRef.current.size,
        lastSeq: lastSeq.current,
        seqs: rows.map((d) => d.seq),
      });
      if (fresh.length === 0) return;
      for (const d of fresh) seenRef.current.add(d.seq);
      lastSeq.current = Math.max(lastSeq.current, ...fresh.map((d) => d.seq));
      // 进飞层前再按 seq 挡一道（flying 里已有 = 还在飞，不重发）。每条带
      // 入队时刻，渲染时超时强摘（见渲染段）——不靠 animationend 兜底。
      const nowMs = Date.now();
      setFlying((prev) => {
        const inFlight = new Set(prev.map((e) => e.row.seq));
        const add = fresh.filter((d) => !inFlight.has(d.seq));
        if (add.length !== fresh.length) console.debug('[danmaku] in-flight dedupe', { drop: fresh.length - add.length });
        return [...prev, ...add.map((d) => ({ row: d, at: nowMs }))].slice(-6);
      });
      setHistory((prev) => {
        const cutoff = Date.now() - DANMAKU_TTL_MS;
        const next = [...prev, ...fresh].filter((d) => danmakuFresh(d, cutoff));
        writeHistory(shareId, next, epochRef.current);
        return next;
      });
    },
    [shareId],
  );

  // 增量拉取：零轮询——弹幕 POST 落库即广播 invalidate('share.danmaku')，访客
  // SSE 把它桥成 window 事件（SHARE_INVALIDATE_PREFIX），这里接住拉增量；首拍
  // 自拉，其余全靠帧。带 epoch：服务端纪元变了回全量，本地按 reset 重记。
  useEffect(() => {
    if (!historyLoaded) return;
    let stopped = false;
    const pull = async (): Promise<void> => {
      try {
        const data = await guestFetch<{ danmaku: ShareDanmakuRow[] }>(
          `/api/share/${shareId}/danmaku?after=${lastSeq.current}&epoch=${encodeURIComponent(epochRef.current)}`,
        );
        if (stopped) return;
        absorb(data.danmaku);
      } catch {
        // 弹幕失败不打扰对话主面
      }
    };
    void pull();
    const onInvalidate = (): void => void pull();
    window.addEventListener(SHARE_INVALIDATE_PREFIX + 'share.danmaku', onInvalidate);
    return () => {
      stopped = true;
      window.removeEventListener(SHARE_INVALIDATE_PREFIX + 'share.danmaku', onInvalidate);
    };
  }, [shareId, absorb, historyLoaded]);

  const send = useCallback(async () => {
    const body = text.trim();
    if (!body || sending || !historyLoaded) return;
    setSending(true);
    try {
      // POST 响应自带本条 row：就地发射（零延迟），不再另发 GET——那一路与失效
      // 帧拉增量并发时同批重叠，是重复弹幕的源头之一。其他窗口靠 invalidate 帧跟上。
      const r = await guestFetch<{ danmaku: ShareDanmakuRow }>(`/api/share/${shareId}/danmaku`, {
        method: 'POST',
        body: JSON.stringify({ text: body, sender: name.trim() || undefined }),
      });
      setText('');
      absorb([r.danmaku], { src: 'send' });
    } catch {
      // 发送失败静默（下一条再试）
    }
    setSending(false);
  }, [shareId, text, name, sending, absorb, historyLoaded]);

  const commitName = (): void => {
    const next = name.trim().slice(0, 24) || randomGuestName();
    onName(next);
    try {
      localStorage.setItem(NAME_KEY, next);
    } catch {
      // 隐私模式写不进：本次会话内仍生效
    }
    setEditingName(false);
  };

  return (
    <div className="relative shrink-0 border-t border-edge/[0.08] bg-neutral-950/95 px-3 pb-1.5 pt-1">
      {/* 横飞层：新弹幕从右侧进场、匀速左移飞出（子弹幕流）。**fixed 全视口**——
          纵向落点 = style.y 视口高度百分比（全屏随机，与主框飞层同布局）；外观
          （颜色/字号/透明度/速度）= 后端广播时随机的 style（各端统一）。动画
          结束即摘，超时强摘兜底（被挤出渲染窗的条目收不到 animationend）。 */}
      <div className="pointer-events-none fixed inset-0 z-40 overflow-hidden" aria-hidden>
        {(() => {
          const nowMs = Date.now();
          // 渲染前按 seq 去重（最后防线）+ 超时强摘：飞完的、收不到动画结束
          // 事件的，到点一律出列——state 里不留残影，不会滑回重播
          const seenFly = new Set<number>();
          const flyRows = flying.filter(({ row, at }) => {
            if (nowMs - at > DANMAKU_FLY_MS + 500) return false;
            if (seenFly.has(row.seq)) return false;
            seenFly.add(row.seq);
            return true;
          });
          if (flyRows.length !== flying.length) {
            const expired = flying.length - flyRows.length;
            window.setTimeout(() => {
              const keepAt = Date.now() - DANMAKU_FLY_MS - 500;
              setFlying((prev) => prev.filter((e) => e.at > keepAt));
            }, 0);
            if (expired > 0) console.debug('[danmaku] render expire/dedupe', { expired });
          }
          return flyRows.map(({ row: d }) => {
            const st = danmakuStyleOf(d, light);
            return (
              <div
                key={d.seq}
                className="share-danmaku-fly absolute whitespace-nowrap rounded-full px-2.5 py-1 shadow-mac"
                style={{
                  top: `${st.topPct}vh`,
                  animationDuration: `${(12 + st.speedIdx * 2)}s`,
                  color: st.color,
                  fontSize: `${st.fontSize}px`,
                  opacity: st.opacity,
                  background: st.pillBg,
                  border: st.pillBorder,
                }}
                onAnimationEnd={() => setFlying((prev) => prev.filter((x) => x.row.seq !== d.seq))}
              >
                <span
                  className="mr-1.5 rounded px-1 py-px text-10 font-medium"
                  style={{ background: light ? 'rgba(255,255,255,0.12)' : 'rgba(0,0,0,0.08)' }}
                >
                  {d.sender}
                </span>
                {d.text}
              </div>
            );
          });
        })()}
      </div>
      {/* 历史收纳条：回到文档流（贴输入框上沿、不盖对话文字），高度只比图标
          上下各多 1px；整条可点，矮梯形拉手，点击展开历史抽屉（本窗口收过的
          弹幕，sessionStorage 持久；升序钉底 = 最新） */}
      <Tooltip
        label={`${t('share.danmakuHistory')}${history.length > 0 ? ` (${history.length})` : ''}`}
        className="relative z-10 mx-auto -mb-px flex w-full"
      >
        <button
          type="button"
          onClick={() => setDrawerOpen((v) => !v)}
          className="flex w-full items-center justify-center py-px text-neutral-500 transition-colors hover:bg-neutral-900/80 hover:text-neutral-200"
          style={{ clipPath: 'polygon(0 100%, 6px 0, calc(100% - 6px) 0, 100% 100%)' }}
          aria-label={t('share.danmakuWall')}
        >
          <ChevronUp className={`h-3 w-3 transition-transform duration-200 ${drawerOpen ? 'rotate-180' : ''}`} />
        </button>
      </Tooltip>
      {drawerOpen && (
        <div
          className="absolute inset-x-0 bottom-full flex min-h-[120px] flex-col overflow-hidden rounded-t-xl border border-b-0 border-edge/[0.08] bg-neutral-950/95 shadow-mac"
          style={{ height: drawerH }}
          ref={drawerRef}
        >
          {/* 顶边拖拽把手：贴住抽屉上沿，光标 ns-resize */}
          <div
            onPointerDown={startResize}
            className="h-1.5 shrink-0 cursor-ns-resize"
            aria-hidden
          />
          <div className="flex shrink-0 items-center justify-between px-3 py-1.5 text-10 text-neutral-500">
            <span>{t('share.danmakuWall')}</span>
            <button type="button" onClick={() => setDrawerOpen(false)} className="text-neutral-500 hover:text-neutral-200">
              ×
            </button>
          </div>
          <div className="min-h-0 flex-1 space-y-1 overflow-y-auto px-3 pb-2">
            {history.length === 0 && <p className="py-2 text-xs text-neutral-600">—</p>}
            {history.map((d) => (
              <p key={d.seq} className="flex min-w-0 items-baseline gap-1.5 text-xs">
                <span className="shrink-0 text-10 text-neutral-600">{formatStamp(d.at)}</span>
                <span className="shrink-0 rounded bg-sky-500/15 px-1 py-px text-10 font-medium text-sky-300">{d.sender}</span>
                <span className="min-w-0 break-words text-neutral-300">{d.text}</span>
              </p>
            ))}
          </div>
        </div>
      )}
      <div className="flex items-center gap-2">
        {editingName ? (
          <input
            value={name}
            autoFocus
            maxLength={24}
            onChange={(e) => onName(e.target.value)}
            onBlur={commitName}
            onKeyDown={(e) => e.key === 'Enter' && commitName()}
            className="w-28 shrink-0 rounded border border-neutral-700 bg-neutral-900 px-2 py-1 text-xs text-neutral-200 outline-none focus:border-neutral-500"
          />
        ) : (
          <Tooltip label={t('share.danmakuRename')}>
            <button
              type="button"
              onClick={() => setEditingName(true)}
              className="shrink-0 rounded bg-sky-500/15 px-1.5 py-1 text-10 font-medium text-sky-300 transition-colors hover:bg-sky-500/25"
            >
              {name || '…'}
            </button>
          </Tooltip>
        )}
        <input
          value={text}
          maxLength={200}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && void send()}
          placeholder={t('share.danmakuPlaceholder')}
          className="min-w-0 flex-1 rounded border border-neutral-800 bg-neutral-900 px-2 py-1 text-xs text-neutral-200 placeholder:text-neutral-600 outline-none focus:border-neutral-600"
        />
        <button
          type="button"
          disabled={sending || !text.trim()}
          onClick={() => void send()}
          className="shrink-0 rounded bg-blue-600 px-2.5 py-1 text-xs text-white transition-colors hover:bg-blue-500 disabled:opacity-40"
        >
          {t('share.danmakuSend')}
        </button>
      </div>
    </div>
  );
}

function TabButton({
  active,
  onClick,
  icon,
  disabled,
  children,
}: {
  active: boolean;
  onClick: () => void;
  icon: React.ReactNode;
  disabled?: boolean;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className={`inline-flex items-center gap-1 rounded border px-2 py-1 text-xs transition-colors ${
        active
          ? 'border-blue-500/40 bg-blue-500/10 text-blue-300'
          : 'border-edge/[0.08] text-neutral-400 hover:text-neutral-200 disabled:opacity-30'
      }`}
    >
      {icon}
      {children}
    </button>
  );
}

/** 回合收尾族（与 rpg/progress-store 同一口径：Stop / StopFailure / TurnAborted）。 */
const TURN_CLOSE_TYPES = new Set(['Stop', 'StopFailure', 'TurnAborted']);

/** 回合在跑判据：升序事件流里末条 prompt 之后还没遇到任何收尾族事件。 */
function turnRunning(events: HookEventRow[]): boolean {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (promptOf(e)) return true;
    if (turnSummaryOf(e) || TURN_CLOSE_TYPES.has(e.eventType)) return false;
  }
  return false;
}

/** 只读对话渲染：用户 prompt ∪ 每轮 Stop 总结（与主对话同一取数判据，无投递行/操作）；
 *  末条 prompt 之后还没跟 Stop 总结 = 回合在跑，尾部亮「生成中」脉动。 */
function ConversationView({
  events,
  narration,
  running,
  sessionId,
  shareId,
  loading,
  live,
}: {
  events: HookEventRow[];
  narration: ReadonlyArray<{ at: string | null; text: string }> | null;
  running: boolean;
  sessionId: string;
  shareId: string;
  /** 三态：null = 首拉未回（出骨架）；false = 已回且无消息（出空态文案）。 */
  loading: boolean | null;
  /** 生成中滚动带素材（最近 40 条不分类型事件）：摘要与停滞计时的判据源。 */
  live?: HookEventRow[];
}) {
  const t = useT();
  const bottomRef = useRef<HTMLDivElement | null>(null);
  // 图片大图预览（用户气泡缩略图点开；src 恒走访客端点 /share/:id/images/:imageId）
  const [lightbox, setLightbox] = useState<{ src: string; alt: string } | null>(null);
  // 触屏翻页手势挂 coarse 指针（与主对话同判据）；写死 false = 移动端滑动失效。
  const coarse = useIsCoarsePointer();

  // 与主对话同一渲染链：events → conversationOf → withNarration（过程输出并入）
  // → convUnits（连续旁白折叠层）。只读面 selecting 恒 false。
  const entries = useMemo(
    () => withNarration(conversationOf(events, HARNESS_LIFECYCLE.claude!), narration ?? null),
    [events, narration],
  );
  const units = useMemo(() => convUnits(entries), [entries]);
  // 新消息钉底：仅当**渲染单元数**增加且用户已在底部附近才滚——events.length
  // 每拍微变（旁白键合并/翻页批注入）都触发 scrollIntoView 会表现为反复从头滚
  //（重排时视口先到顶、smooth 钉底再来一遍）。首拍（prev=-1）无条件即时钉底：
  // 进页就落在最新消息上，smooth 会从顶部滚一路、观感是「进页在顶部」。
  const unitCount = units.length;
  const prevUnitCount = useRef(-1);
  useEffect(() => {
    // 空态不记账：首拍 effect 跑在数据到达前（units=0，scrollTo 无内容可滚），
    // 数据到达后 prev 已不是 -1、又不在底部附近就不滚了——首次有内容仍算首拍。
    if (unitCount === 0 || unitCount === prevUnitCount.current) return;
    const first = prevUnitCount.current === -1;
    prevUnitCount.current = unitCount;
    const scroller = bottomRef.current?.closest('main');
    if (first) {
      scroller?.scrollTo({ top: scroller.scrollHeight });
      return;
    }
    const nearBottom =
      scroller == null ||
      scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 160;
    if (nearBottom) bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [unitCount]);
  // 折叠态机（对齐 SessionMessages）：手动账优先，没记过账 = 最新那条展开
  // （回复与发送各认各的最新；旁白段不认——它们收纳在叠层里）
  const [expanded, setExpanded] = useState<Map<string, boolean>>(new Map());
  const newestAssistantKey = useMemo(() => {
    for (let i = entries.length - 1; i >= 0; i--) {
      const e = entries[i]!;
      if (e.role === 'assistant' && e.narration !== true) return e.key;
    }
    return null;
  }, [entries]);
  const newestUserKey = useMemo(() => {
    for (let i = entries.length - 1; i >= 0; i--) {
      if (entries[i]!.role === 'user') return entries[i]!.key;
    }
    return null;
  }, [entries]);
  const isOpen = useCallback(
    (key: string) => expanded.get(key) ?? (key === newestAssistantKey || key === newestUserKey),
    [expanded, newestAssistantKey, newestUserKey],
  );
  const toggleOpen = useCallback(
    (key: string) => setExpanded((prev) => new Map(prev).set(key, !isOpen(key))),
    [isOpen],
  );

  // 生成中的活动证据：最近一条**有摘要**的事件（工具调用/通知都算——与主对话
  // liveText 同判据）；SSE hook 帧不带 live 素材，活动证据只在慢刷时更新。
  const liveText = useMemo(() => {
    if (!running || !live) return null;
    for (let i = live.length - 1; i >= 0; i--) {
      const s = summarizeEvent(live[i]!).trim();
      if (s) return { text: s, at: live[i]!.createdAt };
    }
    return null;
  }, [running, live]);
  // 停滞等待计时：生成中持续 15s 没有新活动才显示「已等待 Xs」（Clock 组件
  // 每秒跳；证据时刻从 liveText.at 来）。
  const [stalledSecs, setStalledSecs] = useState<number | null>(null);
  useEffect(() => {
    if (!running || !liveText) {
      setStalledSecs(null);
      return;
    }
    const base = Date.parse(liveText.at);
    if (!Number.isFinite(base)) {
      setStalledSecs(null);
      return;
    }
    const tick = (): void => {
      const idle = Math.floor((Date.now() - base) / 1000);
      setStalledSecs(idle >= STALL_SHOW_AFTER_S ? idle : null);
    };
    tick();
    const timer = setInterval(tick, 1_000);
    return () => clearInterval(timer);
  }, [running, liveText]);

  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-3 p-3">
      {/* 首拉未回（左零右满的气泡形状，与对话同构）；数据到了但真没消息才出空态文案 */}
      {entries.length === 0 && !running && loading === null && (
        <div className="flex flex-col gap-3" aria-busy="true">
          {[64, 80, 72, 56].map((w, i) => (
            <div key={i} className={`flex ${i % 2 ? 'justify-end' : 'justify-start'}`}>
              <Skeleton className={`${i % 2 ? 'h-9' : 'h-16 w-full'} rounded-lg`} style={{ maxWidth: `${w}%` }} />
            </div>
          ))}
        </div>
      )}
      {entries.length === 0 && !running && loading === false && (
        <p className="py-8 text-center text-xs text-neutral-600">{t('share.noMessages')}</p>
      )}
      {units.map((unit) => {
        if (unit.kind === 'rewind') return null;
        if (unit.kind === 'group') {
          // group/stack：桌面翻页箭头挂 hover 在这层（opacity-0 → group-hover 显）
          return (
            <div key={unit.group.key} className="flex justify-start group/stack">
              <NarrationStack group={unit.group} sessionId={sessionId} active selecting={false} coarse={coarse} previewable={false} isOpen={isOpen} toggleOpen={toggleOpen} />
            </div>
          );
        }
        const m = unit.entry;
        if (m.role === 'user') {
          // 带图条目按 `[Image #N]` 记号把图内联回正文（主对话同款切段）；图
          // 源走访客端点（share cookie 认可 + 会话归属校验），不是主站 /images。
          const images = (m.attachments ?? []).filter(isImageUpload);
          const inlineSegs = images.length > 0 ? imageMarkerSegments(m.text, images) : null;
          const inlinedIds = new Set<string>();
          for (const s of inlineSegs ?? []) if (s.kind === 'image') inlinedIds.add(s.image.id);
          const previewAtts = images.filter((a) => !inlinedIds.has(a.id));
          const imgSrc = (a: UploadFile): string => `${API_BASE}/share/${shareId}/images/${a.id}`;
          return (
            <div key={m.key} className="flex items-end justify-end gap-1">
              {/* 三分色对齐（b00b110c）：蓝=用户手敲，紫=其他会话发来（weave 投递或宿主 SendMessage） */}
              <div
                className={`min-w-0 max-w-[85%] rounded-lg border px-2 py-1.5 ${
                  m.fromWeave === true || m.fromName != null
                    ? 'border-violet-500/40 bg-violet-950'
                    : 'border-blue-500/40 bg-blue-900'
                }`}
              >
                <div className="mb-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
                  {m.fromWeave && (
                    <span className="shrink-0 rounded bg-blue-500/15 px-1 py-px text-10 font-medium text-blue-300">weave</span>
                  )}
                  {/* 其他会话发来的（宿主 SendMessage）：挂发送方会话名，与主对话同款 */}
                  {m.fromName != null && m.fromWeave !== true && (
                    <span className="shrink-0 rounded border border-edge/[0.12] px-1 py-px text-10 text-neutral-400">{m.fromName}</span>
                  )}
                  <span className="ml-auto shrink-0 text-10 text-neutral-400">{formatStamp(m.at)}</span>
                </div>
                {/* 未内联的图（老消息无记号）出缩略图行 */}
                {previewAtts.length > 0 && (
                  <div className="mb-1 flex flex-wrap gap-1.5">
                    {previewAtts.map((a) => (
                      <button
                        key={a.id}
                        type="button"
                        onClick={() => setLightbox({ src: imgSrc(a), alt: a.name })}
                        className="block h-14 w-14 overflow-hidden rounded border border-edge/[0.12] bg-neutral-950"
                      >
                        <img src={imgSrc(a)} alt={a.name} className="h-full w-full object-cover" loading="lazy" />
                      </button>
                    ))}
                  </div>
                )}
                {/* 长发送气泡同规收纳：超六行收三行 + 底部渐隐（与主对话同款）。
                    带图分段不收（收了会把图藏进渐隐，主对话同判据）。 */}
                {inlineSegs ? (
                  <div className="flex flex-col gap-1 [&_p]:whitespace-pre-wrap">
                    {inlineSegs.map((seg, i) =>
                      seg.kind === 'image' ? (
                        <button
                          key={i}
                          type="button"
                          onClick={() => setLightbox({ src: imgSrc(seg.image), alt: seg.image.name })}
                          className="block h-20 w-20 overflow-hidden rounded border border-edge/[0.12] bg-neutral-950"
                        >
                          <img src={imgSrc(seg.image)} alt={seg.image.name} className="h-full w-full object-cover" loading="lazy" />
                        </button>
                      ) : seg.text.trim() ? (
                        <div key={i} className="[&_p]:whitespace-pre-wrap break-words text-xs leading-relaxed">
                          <AssistantMarkdown text={seg.text} />
                        </div>
                      ) : null,
                    )}
                  </div>
                ) : (
                  <Collapsible text={m.text} open={isOpen(m.key)} onToggle={() => toggleOpen(m.key)} disabled={false}>
                    <div className="[&_p]:whitespace-pre-wrap break-words text-xs leading-relaxed">
                      <AssistantMarkdown text={m.text} />
                    </div>
                  </Collapsible>
                )}
              </div>
            </div>
          );
        }
        if (m.role === 'assistant') {
          return (
            <div key={m.key} className="flex items-end justify-start gap-1">
              <div
                className={`min-w-0 max-w-[92%] rounded-lg border px-2 py-1.5 ${
                  m.failed ? 'border-red-500/40 bg-red-950' : 'border-edge/[0.1] bg-neutral-900'
                }`}
              >
                <div className="mb-0.5 flex items-center gap-1.5 text-10 text-neutral-600">
                  {formatStamp(m.at)}
                  {m.narration === true && (
                    <span className="shrink-0 rounded bg-neutral-500/15 px-1 py-px text-10 font-medium text-neutral-400">
                      {t('tasks.convNarration')}
                    </span>
                  )}
                </div>
                <Collapsible text={m.text} open={isOpen(m.key)} onToggle={() => toggleOpen(m.key)} disabled={false}>
                  <div className="[&_p]:whitespace-pre-wrap">
                    <AssistantMarkdown text={m.text} />
                  </div>
                </Collapsible>
              </div>
            </div>
          );
        }
        return null;
      })}
      {running && (
        <div className="flex items-end justify-start gap-1">
          <div className="flex items-center gap-2 rounded-lg border border-edge/[0.1] bg-neutral-900 px-2 py-1.5 text-xs text-neutral-400">
            <span className="inline-flex gap-1" aria-hidden>
              <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-neutral-500 [animation-delay:0ms]" />
              <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-neutral-500 [animation-delay:150ms]" />
              <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-neutral-500 [animation-delay:300ms]" />
            </span>
            {t('share.guestRunning')}
            {stalledSecs != null && (
              <span className="shrink-0 text-10 text-neutral-500 tabular-nums">
                {t('share.guestStalled', { s: stalledSecs })}
              </span>
            )}
          </div>
        </div>
      )}
      <div ref={bottomRef} />
      {lightbox && <ImageLightbox src={lightbox.src} alt={lightbox.alt} onClose={() => setLightbox(null)} />}
    </div>
  );
}

/** 访客页外壳：card 形态对齐 dashboard 登录页（居中卡片 + 品牌标记）。 */
function GuestShell({ children, card }: { children: React.ReactNode; card?: boolean }) {
  const t = useT();
  return (
    <div className="flex h-full items-center justify-center bg-neutral-950 p-4 text-neutral-200">
      {card ? (
        <div className="w-full max-w-xs rounded-2xl border border-neutral-800 bg-neutral-900/60 p-6">
          <div className="mb-4 flex items-center gap-2 text-neutral-300">
            <WeaveMark className="h-[15px] w-auto" />
            <span className="text-sm font-medium">{t('share.short')}</span>
          </div>
          {children}
        </div>
      ) : (
        children
      )}
    </div>
  );
}
