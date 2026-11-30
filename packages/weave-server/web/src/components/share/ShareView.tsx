import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Eye, MessageSquare, MonitorCog, Moon, SquareTerminal, Sun } from 'lucide-react';
import { AssistantMarkdown } from '@/components/ui/assistant-markdown';
import { TerminalView } from '@/components/TerminalView';
import { Tooltip } from '@/components/ui/tooltip';
import { WeaveMark } from '@/components/WeaveLogo';
import { setThemePreference, useThemePreference } from '@/lib/theme';
import { promptOf, turnSummaryOf, formatStamp } from '@/lib/hook-payload';
import { HARNESS_LIFECYCLE } from '@weavecode/core/harness';
import { conversationOf, withNarration } from '@/components/tasks/conv-model';
import { convUnits, NarrationStack } from '@/components/tasks/conv-stack';
import type { HookEventRow, ShareDanmakuRow } from '@/lib/api';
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
    lastSeenAt: string;
    createdAt: string;
    webInstanceId: string | null;
  } | null;
  events: HookEventRow[];
  narration: ReadonlyArray<{ at: string | null; text: string }> | null;
}

const POLL_MS = 5_000;
const HEARTBEAT_MS = 60_000;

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
  const [password, setPassword] = useState('');
  const [loginError, setLoginError] = useState<string | null>(null);
  const [loggingIn, setLoggingIn] = useState(false);
  const [payload, setPayload] = useState<ShareSessionPayload | null>(null);
  const [tab, setTab] = useState<'chat' | 'terminal'>('chat');
  const lastId = useRef(0);
  const themePref = useThemePreference();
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

  // 数据面：增量轮询（拉取即续期观看 + cookie 滑动续期）；401 回密码门。
  useEffect(() => {
    if (meta === null || !meta.authenticated) return;
    let stopped = false;
    const pull = async (): Promise<void> => {
      try {
        const after = lastId.current > 0 ? `?after=${lastId.current}` : '';
        const data = await guestFetch<ShareSessionPayload>(`/api/share/${shareId}/session${after}`);
        if (stopped) return;
        setPayload((prev) => {
          // narration 内容没变就不换引用（旁白每拍重算会触发全链重渲染 → 气泡闪动）
          const nextNarration =
            data.narration != null &&
            prev?.narration != null &&
            data.narration.length === prev.narration.length
              ? prev.narration
              : data.narration;
          return after === ''
            ? { ...data, narration: nextNarration }
            : {
                session: data.session ?? prev?.session ?? null,
                events: [...(prev?.events ?? []), ...data.events],
                narration: nextNarration,
              };
        });
        for (const e of data.events) lastId.current = Math.max(lastId.current, e.id);
      } catch (e) {
        if (e instanceof GuestError && e.status === 401) {
          setMeta((m) => (m ? { ...m, authenticated: false } : m));
          setPayload(null);
          lastId.current = 0;
        }
      }
    };
    void pull();
    const timer = setInterval(() => void pull(), POLL_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [meta?.authenticated, shareId]);

  // 心跳：对话与终端都不动弹时也续期（数据轮询只在对话 tab 有效负载变化时也照跑，
  // 但切走终端 tab 依旧轮询着——本定时器是兜底，正常情况下与轮询重叠无害）。
  useEffect(() => {
    if (meta === null || !meta.authenticated) return;
    const timer = setInterval(() => {
      void guestFetch(`/api/share/${shareId}/heartbeat`, { method: 'POST' }).catch(() => {});
    }, HEARTBEAT_MS);
    return () => clearInterval(timer);
  }, [meta?.authenticated, meta, shareId]);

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
          <input
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && password && void login()}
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
  return (
    <div className="flex h-dvh flex-col bg-neutral-950 text-neutral-200">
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
      <div className="flex shrink-0 gap-1 border-b border-edge/[0.08] px-3 py-1.5">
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
      </div>
      <main className="min-h-0 flex-1 overflow-y-auto">
        {tab === 'chat' ? (
          <ConversationView
            events={payload?.events ?? []}
            narration={payload?.narration ?? null}
            running={turnRunning(payload?.events ?? [])}
          />
        ) : session?.webInstanceId ? (
          <TerminalView instanceId={session.webInstanceId} interactive={false} />
        ) : null}
      </main>
      <DanmakuBar shareId={shareId} name={name} onName={setName} />
    </div>
  );
}

// ---- 弹幕（访客可发；名字登记 localStorage 持久，随机分配可改） ----

const DANMAKU_POLL_MS = 3_000;
const NAME_KEY = 'weave:share-name';
/** 弹幕历史（本 tab 专属，关窗即散）与拉取游标的 sessionStorage key。 */
const danmakuKey = (shareId: string): string => `weave:share-danmaku:${shareId}`;

function readHistory(shareId: string): ShareDanmakuRow[] {
  try {
    const raw = sessionStorage.getItem(danmakuKey(shareId));
    return raw ? (JSON.parse(raw) as ShareDanmakuRow[]) : [];
  } catch {
    return [];
  }
}

function writeHistory(shareId: string, rows: ShareDanmakuRow[]): void {
  try {
    sessionStorage.setItem(danmakuKey(shareId), JSON.stringify(rows));
    sessionStorage.setItem(`${danmakuKey(shareId)}:cursor`, String(rows[rows.length - 1]?.seq ?? 0));
  } catch {
    // 存不进就只在内存里活
  }
}

function readCursor(shareId: string): number {
  try {
    return Number(sessionStorage.getItem(`${danmakuKey(shareId)}:cursor`) ?? 0) || 0;
  } catch {
    return 0;
  }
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

function DanmakuBar({ shareId, name, onName }: { shareId: string; name: string; onName: (n: string) => void }) {
  const t = useT();
  const [editingName, setEditingName] = useState(false);
  const [text, setText] = useState('');
  // flying：待发射的弹幕（横飞动画进行中）；history：本窗口历史（sessionStorage
  // ——用户裁决：服务端不落库，历史只活在本 tab，关窗即散）
  const [flying, setFlying] = useState<ShareDanmakuRow[]>([]);
  const [history, setHistory] = useState<ShareDanmakuRow[]>(() => readHistory(shareId));
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [sending, setSending] = useState(false);
  const lastSeq = useRef(readCursor(shareId));

  const absorb = useCallback(
    (rows: ShareDanmakuRow[]): void => {
      if (rows.length === 0) return;
      lastSeq.current = Math.max(lastSeq.current, ...rows.map((d) => d.seq));
      setFlying((prev) => [...prev, ...rows].slice(-20));
      setHistory((prev) => {
        const next = [...prev, ...rows].slice(-100);
        writeHistory(shareId, next);
        return next;
      });
    },
    [shareId],
  );

  // 增量拉取：3s 快轮询——所有打开本分享的窗口都在拉同一端点，一发即广播
  // （延迟 ≤3s，不发弹幕的窗口也靠这拍看到，零新通道）。
  useEffect(() => {
    let stopped = false;
    const pull = async (): Promise<void> => {
      try {
        const data = await guestFetch<{ danmaku: ShareDanmakuRow[] }>(
          `/api/share/${shareId}/danmaku?after=${lastSeq.current}`,
        );
        if (stopped) return;
        absorb(data.danmaku);
      } catch {
        // 弹幕失败不打扰对话主面
      }
    };
    void pull();
    const timer = setInterval(() => void pull(), DANMAKU_POLL_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [shareId, absorb]);

  const send = useCallback(async () => {
    const body = text.trim();
    if (!body || sending) return;
    setSending(true);
    try {
      await guestFetch(`/api/share/${shareId}/danmaku`, {
        method: 'POST',
        body: JSON.stringify({ text: body, sender: name.trim() || undefined }),
      });
      setText('');
      // 发完立刻拉一拍：本窗口零延迟发射（其他窗口 ≤3s 跟上）
      const data = await guestFetch<{ danmaku: ShareDanmakuRow[] }>(
        `/api/share/${shareId}/danmaku?after=${lastSeq.current}`,
      );
      absorb(data.danmaku);
    } catch {
      // 发送失败静默（下一条再试）
    }
    setSending(false);
  }, [shareId, text, name, sending, absorb]);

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
    <div className="relative shrink-0 border-t border-edge/[0.08] bg-neutral-950/95 px-3 py-1.5">
      {/* 横飞层：新弹幕从右侧进场、匀速左移飞出（子弹幕流）。飞行 12s 后由
          key 帧动画自然结束，容器定期裁旧防堆积。 */}
      <div className="pointer-events-none absolute inset-x-0 bottom-full h-24 overflow-hidden" aria-hidden>
        {flying.slice(-6).map((d, i) => (
          <div
            key={d.seq}
            className="share-danmaku-fly absolute whitespace-nowrap rounded-full bg-neutral-900/80 px-2.5 py-1 text-xs text-neutral-200 shadow-mac"
            style={{ top: `${(i % 4) * 22}px`, animationDuration: '12s', animationDelay: `${(d.seq % 5) * 0.3}s` }}
          >
            <span className="mr-1.5 rounded bg-sky-500/25 px-1 py-px text-10 font-medium text-sky-300">{d.sender}</span>
            {d.text}
          </div>
        ))}
      </div>
      {/* 历史抽屉：上滑面板（本窗口收过的弹幕，sessionStorage 持久，新→旧） */}
      {drawerOpen && (
        <div className="absolute inset-x-0 bottom-full max-h-64 overflow-y-auto rounded-t-xl border border-b-0 border-edge/[0.08] bg-neutral-950/95 shadow-mac">
          <div className="flex items-center justify-between px-3 py-1.5 text-10 text-neutral-500">
            <span>{t('share.danmakuWall')}</span>
            <button type="button" onClick={() => setDrawerOpen(false)} className="text-neutral-500 hover:text-neutral-200">
              ×
            </button>
          </div>
          <div className="space-y-1 px-3 pb-2">
            {history.length === 0 && <p className="py-2 text-xs text-neutral-600">—</p>}
            {[...history].reverse().map((d) => (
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
          <button
            type="button"
            onClick={() => setEditingName(true)}
            className="shrink-0 rounded bg-sky-500/15 px-1.5 py-1 text-10 font-medium text-sky-300 transition-colors hover:bg-sky-500/25"
            title={t('share.danmakuRename')}
          >
            {name || '…'}
          </button>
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
          onClick={() => setDrawerOpen(true)}
          className="shrink-0 rounded border border-edge/[0.08] px-2 py-1 text-xs text-neutral-400 transition-colors hover:text-neutral-200"
          aria-label={t('share.danmakuWall')}
        >
          {t('share.danmakuHistory')}
        </button>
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
}: {
  events: HookEventRow[];
  narration: ReadonlyArray<{ at: string | null; text: string }> | null;
  running: boolean;
}) {
  const t = useT();
  const bottomRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [events.length]);

  // 与主对话同一渲染链：events → conversationOf → withNarration（过程输出并入）
  // → convUnits（连续旁白折叠层）。只读面 selecting 恒 false。
  const entries = useMemo(
    () => withNarration(conversationOf(events, HARNESS_LIFECYCLE.claude!), narration ?? null),
    [events, narration],
  );
  const units = useMemo(() => convUnits(entries), [entries]);
  const isOpen = useCallback(() => true, []);
  const toggleOpen = useCallback(() => {}, []);

  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-3 p-3">
      {entries.length === 0 && !running && <p className="py-8 text-center text-xs text-neutral-600">…</p>}
      {units.map((unit) => {
        if (unit.kind === 'rewind') return null;
        if (unit.kind === 'group') {
          return (
            <div key={unit.group.key} className="flex justify-start">
              <NarrationStack group={unit.group} selecting={false} coarse={false} isOpen={isOpen} toggleOpen={toggleOpen} />
            </div>
          );
        }
        const m = unit.entry;
        if (m.role === 'user') {
          return (
            <div key={m.key} className="flex items-end justify-end gap-1">
              <div className="min-w-0 max-w-[85%] rounded-lg border border-blue-500/40 bg-blue-900 px-2 py-1.5">
                <div className="mb-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
                  {m.fromWeave && (
                    <span className="shrink-0 rounded bg-blue-500/15 px-1 py-px text-10 font-medium text-blue-300">weave</span>
                  )}
                  <span className="ml-auto shrink-0 text-10 text-neutral-400">{formatStamp(m.at)}</span>
                </div>
                <div className="[&_p]:whitespace-pre-wrap break-words text-sm">{m.text}</div>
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
                <div className="[&_p]:whitespace-pre-wrap">
                  <AssistantMarkdown text={m.text} />
                </div>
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
          </div>
        </div>
      )}
      <div ref={bottomRef} />
    </div>
  );
}

/** 访客页外壳：card 形态对齐 dashboard 登录页（居中卡片 + 品牌标记）。 */
function GuestShell({ children, card }: { children: React.ReactNode; card?: boolean }) {
  const t = useT();
  return (
    <div className="flex h-dvh items-center justify-center bg-neutral-950 p-4 text-neutral-200">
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
