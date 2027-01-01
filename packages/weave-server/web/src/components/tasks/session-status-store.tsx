import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  api,
  type HookDispatch,
  type PendingQuestionEntry,
  type SessionGitSummary,
  type SessionRow,
  type SessionTerminal,
} from '@/lib/api';
import type { ModelAliasTarget } from '@weavecode/harness';
import type { Harness } from '@weavecode/core/harness';
import { useAuthState } from '@/lib/auth';
import { useToast } from '@/components/Toast';
import { useT } from '@/i18n/I18nProvider';
import { PROJECTS_QUERY } from '@/hooks/use-projects';
import { useHarnessCatalog } from '@/lib/harness-catalog';
import { registerInvalidator, subscribeHook, subscribePush, paneSessionIds, isPopupWindowRoute, isStandalonePreviewRoute, type HookFrame } from '@/lib/sse';
import {
  mergeSharedAccount,
  readSharedAccount,
  subscribeSharedAccount,
  writeSharedAccount,
} from './shared-account';
import { reconcileUnboundPanes, reconcileWebInstances } from './term-panes/term-pane-store';
import { pruneConvCache } from './conv-model';
import { startupEntriesOf, type AgentInstancesSnapshot } from './startup-entry';
import {
  countSessionsByHarness,
  deriveSessionStatus,
  STALE_SUBAGENT_MS,
  type HarnessSessionCounts,
  type SessionStatus,
} from './session-status';

interface SessionStatusValue {
  /** 全量会话（daemon 侧最近 200，created_at 倒序）；null = 首次加载中。
   *  默认查询不含「已收纳」区——那批行只在列表展开时经 `loadArchived` 进账。 */
  sessions: SessionRow[] | null;
  /** 「已收纳」分区成员（服务端判据 `?archive=only` 拉回来的那批）：列表据此折叠。 */
  archivedIds: ReadonlySet<string>;
  /** projectId（'' = 无项目）→ 已收纳条数（服务端计数，折叠头文案用）。 */
  archivedByProject: Record<string, number>;
  /** 拉已收纳区（列表折叠头点开时调；每次展开都重拉，拿此刻事实）。 */
  loadArchived: () => Promise<void>;
  /** 已收纳分区展开态（会话列表与 `#` 引用选择器共用同一份）。 */
  archivedOpen: boolean;
  setArchivedOpen: (open: boolean) => void;
  /** 全量派发窗口（最近 200）——任务视图分组/待派发区复用同一份。 */
  dispatches: HookDispatch[];
  /** sessionId → 状态。 */
  statuses: Map<string, SessionStatus>;
  /** projectId → 该项目按 harness 的「运行中/打开」计数（项目行徽标；含启动条目）。 */
  projectStats: Map<number, HarnessSessionCounts[]>;
  /** projectId → 分享数 / 观看数求和（项目行分享徽标；会话行字段派生）。 */
  shareStats: Map<number, { shares: number; viewers: number }>;
  /** 最近一次拉取失败的原因（成功即清空）；派发拉取失败不算错（状态降级即可）。 */
  error: string | null;
  /** sessionId → 在途消息条数（服务端 push 'inflightCounts' 的绝对值快照）。 */
  inflight: Map<string, number>;
  /** sessionId → 常驻投递失败行条数（同一帧的 failed 快照；重发/移除即清）。 */
  failedDeliveries: Map<string, number>;
  /** sessionId → 待答阻塞问题（AskUserQuestion / 计划与权限确认）。 */
  questions: Map<string, PendingQuestionEntry>;
  /** harness → 模型别名表（别名 → 真名）：模型下拉两个都摆，真名也认回别名那档。 */
  modelCatalog: Record<string, ModelAliasTarget[]>;
  /** `<projectId>|<targetId>` → 终端窗口实况可见性（terminalTopology 帧随推；
   *  会话列表终端分块组头的「眼睛」同源读它，不再自己打 N 枪）。 */
  terminalVisibility: Map<string, 'visible' | 'hidden'>;
  /** 首屏三路（sessions/dispatches/questions）各自是否已响应过至少一拍（含失败）。 */
  settled: { sessions: boolean; dispatches: boolean; questions: boolean };
  /** 进列表的启动条目（卡片要等首条消息的 harness 的未建档实例，`placeholder` 行）：
   *  会话列表与项目行计数读同一份。未建档实例没有会话身份——不可改名删除、不进
   *  收纳（2026-12-08 用户裁决）。 */
  startupEntries: SessionRow[];
  /** 卡片要等首条消息的 harness（项目 harness 行的 `cardAt`）。 */
  firstTurnHarnesses: ReadonlySet<Harness>;
  /** 手动重拉（刷新按钮；SSE 之外兜底）。resolve = 会话列表拉取失败的原因，成功为 null。 */
  refresh: () => Promise<string | null>;
  /** 单行按需补拉（含重字段）：打开会话时调，light 列表之外把模型/模式/档位/上下文取回。 */
  refreshSession: (sessionId: string) => Promise<void>;
}

const Ctx = createContext<SessionStatusValue | null>(null);

let statusSnapshot: SessionStatusValue | null = null;
const statusSnapshotSubs = new Set<() => void>();
const subscribeStatusSnapshot = (cb: () => void): (() => void) => {
  statusSnapshotSubs.add(cb);
  return () => {
    statusSnapshotSubs.delete(cb);
  };
};

/** 落共享快照：主窗整份写（sessions 全量只它有）；pane 窗只写自己刷新出的
 *  dispatches/questions（派发/作答的写入口以对话窗为准，其余窗广播对齐）。 */
function popupPaneMode(): boolean {
  return isPopupWindowRoute() && !isStandalonePreviewRoute();
}

function shareSnapshot(
  sessions: SessionRow[] | null,
  dispatches: HookDispatch[],
  questions: PendingQuestionEntry[],
  modelCatalog: Record<string, ModelAliasTarget[]>,
  archivedIds: ReadonlySet<string>,
  archivedByProject: Record<string, number>,
): void {
  if (isStandalonePreviewRoute()) return;
  if (popupPaneMode()) {
    mergeSharedAccount({ dispatches, questions, modelCatalog });
    return;
  }
  writeSharedAccount({
    at: Date.now(),
    sessions,
    dispatches,
    questions,
    modelCatalog,
    archivedIds: [...archivedIds],
    archivedByProject,
  });
}

function sameShallowMap<K, V>(a: ReadonlyMap<K, V>, b: ReadonlyMap<K, V>): boolean {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const [k, v] of a) if (!b.has(k) || b.get(k) !== v) return false;
  return true;
}

function sameQuestions(
  a: ReadonlyMap<string, PendingQuestionEntry>,
  b: ReadonlyMap<string, PendingQuestionEntry>,
): boolean {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const [k, v] of a) {
    const other = b.get(k);
    if (other !== v && JSON.stringify(other) !== JSON.stringify(v)) return false;
  }
  return true;
}

function sameRow(a: SessionRow, b: SessionRow): boolean {
  const ak = Object.keys(a) as Array<keyof SessionRow>;
  if (ak.length !== Object.keys(b).length) return false;
  for (const k of ak) {
    const av = a[k];
    const bv = b[k];
    if (av === bv) continue;
    if (typeof av === 'object' && typeof bv === 'object' && av !== null && bv !== null) {
      if (JSON.stringify(av) !== JSON.stringify(bv)) return false;
    } else return false;
  }
  return true;
}

function sameCatalog(a: Record<string, ModelAliasTarget[]>, b: Record<string, ModelAliasTarget[]>): boolean {
  if (a === b) return true;
  const ak = Object.keys(a);
  const bk = Object.keys(b);
  if (ak.length !== bk.length) return false;
  for (const k of ak) {
    if (!(k in b)) return false;
    if (JSON.stringify(a[k]) !== JSON.stringify(b[k])) return false;
  }
  return true;
}

/** 后端 push 的行级补丁最新一份（terminal / pidAlive / interruptedAt / effort）。 */
export interface RowPushPatch {
  terminal?: Record<string, SessionTerminal | null>;
  alive?: Record<string, boolean>;
  interrupted?: Record<string, number>;
  effort?: Record<string, string>;
}

/**
 * 把 push 补丁并上一批行（GET 回来的或已有的）。四字段各自口径，别互相抄：
 * terminal/pidAlive/effort **缺键 = 不动**（那会话这帧没报），interrupted
 * **缺键 = 已恢复**（不在快照里即被新事件盖过）。terminal 按 id 比（每次推都是新对象）。
 */
export function applyRowPush(rows: SessionRow[], patch: RowPushPatch): SessionRow[] {
  const { terminal, alive, interrupted, effort } = patch;
  if (!terminal && !alive && !interrupted && !effort) return rows;
  let changed = false;
  const next = rows.map((s) => {
    let row = s;
    const t = terminal?.[s.sessionId];
    if (t !== undefined && row.terminal?.id !== t?.id) row = { ...row, terminal: t };
    const a = alive?.[s.sessionId];
    if (a !== undefined && row.pidAlive !== a) row = { ...row, pidAlive: a };
    const e = effort?.[s.sessionId];
    if (e !== undefined && row.effort !== e) row = { ...row, effort: e };
    if (interrupted) {
      const i = interrupted[s.sessionId] ?? null;
      if ((row.interruptedAt ?? null) !== i) row = { ...row, interruptedAt: i };
    }
    if (row !== s) changed = true;
    return row;
  });
  return changed ? next : rows;
}

/**
 * 全局会话状态总线（唯一真源）：一处拉 sessions + dispatches、一处经 SSE 总线
 * 订阅 hook 帧（overlay / 子 agent 存活账）、一处推导 deriveSessionStatus。
 * 项目行徽标、任务视图会话列表、全局总览都从这里取——此前三处各自 fetch +
 * 各自推导（且各自漏掉别人的输入），状态会漂移。
 */
export function SessionStatusProvider({ children }: { children: ReactNode }) {
  const auth = useAuthState();
  const catalog = useHarnessCatalog();
  const [sessions, setSessions] = useState<SessionRow[] | null>(null);
  /** 「已收纳」分区成员：默认查询不含这批行（`?archive=omit`），展开时才拉进来
   *  （`?archive=only`）——旧会话的标题反查/转录探测不该每次刷新都白算。 */
  const [archivedIds, setArchivedIds] = useState<ReadonlySet<string>>(() => new Set());
  const archivedIdsRef = useRef<ReadonlySet<string>>(archivedIds);
  archivedIdsRef.current = archivedIds;
  /** projectId（'' = 无项目）→ 已收纳条数（服务端计数）：折叠头显示它——未展开时
   *  行根本不在账上。 */
  const [archivedByProject, setArchivedByProject] = useState<Record<string, number>>({});
  const archivedByProjectRef = useRef(archivedByProject);
  archivedByProjectRef.current = archivedByProject;
  const [archivedOpen, setArchivedOpenState] = useState<boolean>(() => {
    try {
      return sessionStorage.getItem('weave:sessions-archived-open') === '1';
    } catch {
      return false;
    }
  });
  const setArchivedOpen = useCallback((open: boolean): void => {
    setArchivedOpenState(open);
    try {
      sessionStorage.setItem('weave:sessions-archived-open', open ? '1' : '0');
    } catch {
      /* 隐私模式：内存态即可 */
    }
  }, []);
  const [dispatches, setDispatches] = useState<HookDispatch[]>([]);
  const [error, setError] = useState<string | null>(null);
  /** 帧处理里要判「这个会话在不在列表上」（新会话第一笔事件得整套重拉一次）。 */
  const sessionsRef = useRef<SessionRow[] | null>(null);
  sessionsRef.current = sessions;
  const dispatchesRef = useRef<HookDispatch[]>([]);
  dispatchesRef.current = dispatches;
  /** 上一次**整套**重拉的落地时刻：帧驱动的补丁攒够这么久就对一次全量
   *  （会话被保留策略删掉、标题改了这类没有事件信号的变化只能这么兜）。 */
  const lastFullAt = useRef(0);
  /** 上一次清理对话 IndexedDB 缓存的时刻（全库扫描，节流到一分钟一次）。 */
  const lastPruneAt = useRef(0);
  /** SSE 即时状态覆盖（帧已到、refetch 未回；refetch 完成后以 API 为准清除）。 */
  const [overlay, setOverlay] = useState<Map<string, SessionStatus>>(new Map());
  /** 后台子 agent 存活账（sessionId → agentId → 最近事件时刻）：spawn 出生、
   *  自身事件续期，Stop/SubagentStop 的 background_tasks 快照整集对账；
   *  读取侧 STALE_SUBAGENT_MS 兜底。回合开合不用帧态——以服务端 turnOpen 为权威。 */
  const [subagents, setSubagents] = useState<Map<string, Map<string, number>>>(new Map());
  /** 在途消息角标（后端 push 的绝对值快照；漏帧由下一次推自我校正）。 */
  const [inflight, setInflight] = useState<Map<string, number>>(new Map());
  /** 在途投递失败角标（同帧 failed 快照；failed 是状态机更靠后的态，优先展示）。 */
  const [failedDeliveries, setFailedDeliveries] = useState<Map<string, number>>(new Map());
  /** 待答阻塞问题：服务端变化时经 `sessionQuestions` 帧直推绝对值快照
   *  （tracker 内存态变化即推；帧到即写，不再帧到后重拉 GET）。 */
  const [questions, setQuestions] = useState<Map<string, PendingQuestionEntry>>(new Map());
  const [modelCatalog, setModelCatalog] = useState<Record<string, ModelAliasTarget[]>>({});
  const questionsRef = useRef<Map<string, PendingQuestionEntry>>(new Map());
  questionsRef.current = questions;
  const modelCatalogRef = useRef<Record<string, ModelAliasTarget[]>>({});
  modelCatalogRef.current = modelCatalog;
  /** 后端 push 的行级补丁最新一份（terminal / pidAlive / interruptedAt / effort）。push 只在
   *  值变时发，**落地前丢掉的那帧不会再来**——首屏列表还没到时先存着，一到立刻并上。 */
  const rowPush = useRef<{
    terminal?: Record<string, SessionTerminal | null>;
    alive?: Record<string, boolean>;
    interrupted?: Record<string, number>;
    effort?: Record<string, string>;
  }>({});
  /** 窗口可见性：terminalTopology 帧整包替换（30s 对账的绝对值快照，无合并语义）。 */
  const [terminalVisibility, setTerminalVisibility] = useState(
    () => new Map<string, 'visible' | 'hidden'>(),
  );
  /** 活 headless 实例精简清单（agentInstances 快照帧，值变才推）：启动条目的
   *  唯一数据源——server /sessions 不再合成占位行（2026-12-08 用户裁决），未建档
   *  实例的可见性全靠这条帧。 */
  const [startupInstances, setStartupInstances] = useState<AgentInstancesSnapshot['instances']>(
    [],
  );
  const t = useT();
  /** 项目列表与 App 的查询同 key，共用一份缓存（不多发请求）。 */
  const projectsQuery = useQuery({ ...PROJECTS_QUERY, enabled: !isStandalonePreviewRoute() });
  const firstTurnHarnesses = useMemo(
    () =>
      new Set(
        (projectsQuery.data ?? [])
          .flatMap((p) => p.harnesses ?? [])
          .filter((h) => h.cardAt === 'first-turn')
          .map((h) => h.id),
      ),
    [projectsQuery.data],
  );
  /** 启动条目只在此派生一次：会话列表与项目行计数同一份，列表里摆了的卡项目徽标
   *  才数得到。起手即有身份的 harness 不出条目（启动反馈归新建按钮的 loading）。 */
  const startupEntries = useMemo(
    () =>
      startupEntriesOf(startupInstances, sessions ?? [], t('tasks.startupTitle'), firstTurnHarnesses),
    [startupInstances, sessions, t, firstTurnHarnesses],
  );

  /** 重字段缓存（模型/模式/档位/上下文）：light 列表不查转录，打开会话时按需
   *  单行补拉后记下，后续 light 刷新用它垫底，避免控制面读数闪空。 */
  const heavyCache = useRef(
    new Map<string, Pick<SessionRow, 'model' | 'modelAlias' | 'mode' | 'effort' | 'contextTokens' | 'contextWindow'>>(),
  );
  const applyHeavy = useCallback((rows: SessionRow[]): SessionRow[] => {
    const cache = heavyCache.current;
    return rows.map((row) => {
      const h = cache.get(row.sessionId);
      if (!h) return row;
      return {
        ...row,
        model: row.model ?? h.model ?? null,
        modelAlias: row.modelAlias ?? h.modelAlias ?? null,
        mode: row.mode ?? h.mode ?? null,
        effort: row.effort ?? h.effort ?? null,
        contextTokens: row.contextTokens ?? h.contextTokens ?? null,
        contextWindow: row.contextWindow ?? h.contextWindow ?? null,
      };
    });
  }, []);

  /** 行级补丁：只重算这几行的判据并就地换行（其余行保持原引用，不重渲染）。
   *  一条 hook 事件只改它自己那条会话的「最新事件 / 回合开合」，不必整套重拉。 */
  const patchRows = useCallback(async (ids: string[]): Promise<void> => {
    if (ids.length === 0) return;
    try {
      const r = await api.listSessions(undefined, ids);
      for (const row of r.sessions) {
        heavyCache.current.set(row.sessionId, {
          model: row.model ?? null,
          modelAlias: row.modelAlias ?? null,
          mode: row.mode ?? null,
          effort: row.effort ?? null,
          contextTokens: row.contextTokens ?? null,
          contextWindow: row.contextWindow ?? null,
        });
      }
      const nextCatalog = r.modelCatalog ?? {};
      setModelCatalog((prev) => {
        const merged = { ...prev, ...nextCatalog };
        return sameCatalog(prev, merged) ? prev : merged;
      });
      setSessions((prev) => {
        const byId = new Map(r.sessions.map((s) => [s.sessionId, s]));
        // pane 窗没有全量账（窄窗只拉自己那条）：null 账直接以补丁行起账，
        // 不能像主窗那样整份丢弃——丢了 sessionRow 就恒缺，控制行永远不渲染。
        if (!prev) return r.sessions;
        let changed = false;
        const next = prev.map((s) => {
          const row = byId.get(s.sessionId);
          if (!row) return s;
          changed = true;
          return applyRowPush([row], rowPush.current)[0] ?? row;
        });
        // 补丁里有主窗账上没有的行（pane 窗切了别的会话视图）也并入
        for (const row of r.sessions) {
          if (!next.some((s) => s.sessionId === row.sessionId)) {
            changed = true;
            next.push(applyRowPush([row], rowPush.current)[0] ?? row);
          }
        }
        // 主窗生产者：行补丁落账即同步共享快照（消费窗靠它对齐）
        if (changed && !popupPaneMode()) {
          shareSnapshot(
            next,
            dispatchesRef.current,
            [...questionsRef.current.values()],
            r.modelCatalog ?? {},
            archivedIdsRef.current,
            archivedByProjectRef.current,
          );
        }
        return changed ? next : prev;
      });
      setError(null);
    } catch {
      // 补丁失败不打扰：下一拍事件还会再来，状态推导降级为帧态与旧值
    }
  }, []);

  /** 首屏三路各自「已响应过至少一拍」（含失败——失败也是响应，启动页据此放行）。 */
  const [settled, setSettled] = useState({ sessions: false, dispatches: false, questions: false });

  const refresh = useCallback(async (): Promise<string | null> => {
    // pane 窗不拉全量 sessions（账本是共享的，主窗管）——只拉派发与待答面。
    const pane = popupPaneMode();
    const [s, d, q] = await Promise.allSettled([
      pane ? Promise.resolve(null) : api.listSessions(undefined, undefined, 'omit', true),
      api.listHookDispatches({ limit: 200 }),
      api.listQuestions(),
    ]);
    // 派发列表失败不报错——状态推导降级为 lastSeenAt/turnOpen，不打扰用户
    if (d.status === 'fulfilled') {
      const next = d.value;
      setDispatches((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
    }
    // 待答面同理静默降级（老 daemon 未升级 = 无此路由）
    if (q.status === 'fulfilled') {
      const next = new Map(q.value.map((entry) => [entry.sessionId, entry]));
      setQuestions((prev) => (sameQuestions(prev, next) ? prev : next));
    }
    if (s.status === 'fulfilled' && s.value) {
      const full = s.value;
      // 默认查询不含「已收纳」区：已拉回来的收纳行原样留在账上（选中/补丁照走），
      // 但重新长进活动列表的那批要退出分区（有事件 = 不再是收纳态）。
      const activeIds = new Set(full.sessions.map((row) => row.sessionId));
      setArchivedIds((prev) => {
        if (prev.size === 0) return prev;
        const next = new Set([...prev].filter((id) => !activeIds.has(id)));
        return next.size === prev.size ? prev : next;
      });
      setSessions((prev) => {
        const active = applyRowPush(applyHeavy(full.sessions), rowPush.current);
        const prevRows = prev ?? [];
        const byId = new Map(prevRows.map((row) => [row.sessionId, row] as const));
        const merged = active.map((row) => {
          const old = byId.get(row.sessionId);
          return old && sameRow(old, row) ? old : row;
        });
        const keep = prevRows.filter(
          (row) => archivedIdsRef.current.has(row.sessionId) && !activeIds.has(row.sessionId),
        );
        const next = keep.length === 0 ? merged : [...merged, ...keep];
        return prev !== null &&
          next.length === prevRows.length &&
          next.every((row, i) => row === prevRows[i])
          ? prev
          : next;
      });
      const nextArchivedByProject = full.archivedByProject ?? {};
      setArchivedByProject((prev) =>
        JSON.stringify(prev) === JSON.stringify(nextArchivedByProject) ? prev : nextArchivedByProject,
      );
      archivedByProjectRef.current = nextArchivedByProject;
      setModelCatalog((prev) => {
        const merged = { ...prev, ...(full.modelCatalog ?? {}) };
        return sameCatalog(prev, merged) ? prev : merged;
      });
      // 对话 IndexedDB 缓存的全量清理（幂等，getAll + 批量 delete）：全量会话账
      // 到手的那拍——不活跃超 24h 的会话整批清，列表里没有的（已删）同批。
      // 全库扫描较重，节流到一分钟一次（全量重拉可能 15s 一拍）。
      if (Date.now() - lastPruneAt.current > 60_000) {
        lastPruneAt.current = Date.now();
        void pruneConvCache(full.sessions.map((row) => ({ sessionId: row.sessionId, lastSeenAt: row.lastSeenAt })));
      }
      lastFullAt.current = Date.now();
      // 行里就带着活实例 id：全量落账即对账一次（push 'webInstance' 只在变化时推，
      // 后开页面/新订阅者靠这里拿到当前值）
      const bySession: Record<string, string> = {};
      for (const row of full.sessions) {
        if (row.webInstanceId) bySession[row.sessionId] = row.webInstanceId;
      }
      reconcileWebInstances(bySession);
    }
    shareSnapshot(
      s.status === 'fulfilled' && s.value ? s.value.sessions : sessionsRef.current,
      d.status === 'fulfilled' ? d.value : dispatchesRef.current,
      q.status === 'fulfilled' ? q.value : [...questionsRef.current.values()],
      modelCatalogRef.current,
      archivedIdsRef.current,
      archivedByProjectRef.current,
    );
    const nextSettled = {
      sessions: true,
      dispatches: d.status === 'fulfilled',
      questions: q.status === 'fulfilled',
    };
    setSettled((prev) =>
      prev.sessions === nextSettled.sessions &&
      prev.dispatches === nextSettled.dispatches &&
      prev.questions === nextSettled.questions
        ? prev
        : nextSettled,
    );
    if (!pane && s.status !== 'fulfilled') {
      const message = s.reason instanceof Error ? s.reason.message : String(s.reason);
      return message;
    }
    return null;
  }, [applyHeavy]);

  /** 拉取失败 = 瞬时故障，走全局 toast（自动消失），不再常驻页面。
   *  连续失败去重：同文案 10s 内只弹一次（SSE 帧驱动的重拉很密）。 */
  const lastToastAt = useRef(0);
  const lastToastMsg = useRef('');
  const toast = useToast();
  const refreshWithToast = useCallback(async (): Promise<string | null> => {
    const message = await refresh();
    if (message == null) return null;
    const now = Date.now();
    if (message !== lastToastMsg.current || now - lastToastAt.current > 10_000) {
      lastToastAt.current = now;
      lastToastMsg.current = message;
      toast.show('error', message);
    }
    return message;
  }, [refresh, toast]);

  /** 拉「已收纳」区（列表折叠头点开时调）：分区判据（进程/回合/待答/派发）只有
   *  服务端有，默认查询不下发这批行——点开才取，取回并进账本（选中/补丁照走）。
   *  每次展开都重拉（新鲜度优先）；失败静默，再点一次就是重试。 */
  const loadArchived = useCallback(async (): Promise<void> => {
    try {
      const r = await api.listSessions(undefined, undefined, 'only', true);
      const fresh = applyRowPush(applyHeavy(r.sessions), rowPush.current);
      const freshIds = new Set(fresh.map((row) => row.sessionId));
      setSessions((prev) => {
        const rest = (prev ?? []).filter(
          (row) => !archivedIdsRef.current.has(row.sessionId) && !freshIds.has(row.sessionId),
        );
        return [...rest, ...fresh];
      });
      setArchivedIds(freshIds);
      setArchivedByProject(r.archivedByProject ?? {});
    } catch {
      // 展开失败不打扰：折叠头还在，再点一次重试
    }
  }, [applyHeavy]);

  // 认证前不拉：Provider 挂在认证门之上，登录页阶段发请求必 401，而错误会一直
  // 留到登录后（Provider 不重挂载）被全局总览渲染成红条。pane 窗不开全局流、不拉
  // 全量：账本从共享快照起（主窗生产者已写好），自己的会话行再由会话流的帧驱动
  // 行补丁保持实时（见下方 hook 订阅——pane 分支照常 patchRows）。
  useEffect(() => {
    if (auth !== 'authenticated' || isStandalonePreviewRoute()) return;
    const paneMode = popupPaneMode();
    if (paneMode) {
      const snap = readSharedAccount();
      if (snap?.sessions) {
        setSessions(applyRowPush(snap.sessions, rowPush.current));
        setDispatches(snap.dispatches);
        setQuestions(new Map(snap.questions.map((entry) => [entry.sessionId, entry])));
        setModelCatalog((prev) => (sameCatalog(prev, snap.modelCatalog) ? prev : snap.modelCatalog));
        if (snap.archivedIds) setArchivedIds(new Set(snap.archivedIds));
        if (snap.archivedByProject) setArchivedByProject(snap.archivedByProject);
        setSettled({ sessions: true, dispatches: true, questions: true });
      }
      void patchRows(paneSessionIds());
      return;
    }
    void refreshWithToast();
  }, [auth, refreshWithToast, patchRows]);

  // 消费者对齐：主窗广播「账本变了」即重读快照（pane 窗不开全局流，账本变化全靠它）。
  // 会话行**按新鲜度合并**（lastSeenAt 新者胜），不整份替换——本窗帧驱动的 patchRows
  // 常比主窗对同一会话的整拉快半拍，无脑覆盖会把刚 patch 到的 turnOpen/lastSeenAt
  // 盖回旧值，「生成中」间歇闪灭（2026-11-27 用户实测，主窗越忙越频发）。
  useEffect(() => {
    if (!popupPaneMode()) return;
    return subscribeSharedAccount(() => {
      const snap = readSharedAccount();
      const snapSessions = snap?.sessions;
      if (!snapSessions) return;
      setSessions((prev) => {
        const merged = new Map(prev?.map((s) => [s.sessionId, s]) ?? []);
        for (const row of snapSessions) {
          const cur = merged.get(row.sessionId);
          merged.set(
            row.sessionId,
            cur && Date.parse(cur.lastSeenAt) > Date.parse(row.lastSeenAt) ? cur : row,
          );
        }
        return applyRowPush([...merged.values()], rowPush.current);
      });
      setDispatches(snap.dispatches);
      setQuestions(new Map(snap.questions.map((entry) => [entry.sessionId, entry])));
      setModelCatalog((prev) => (sameCatalog(prev, snap.modelCatalog) ? prev : snap.modelCatalog));
      if (snap.archivedIds) setArchivedIds(new Set(snap.archivedIds));
      if (snap.archivedByProject) setArchivedByProject(snap.archivedByProject);
    });
  }, []);

  // 在途消息角标：后端按 message.* 事件重算并推绝对值快照（无轮询、无重拉）。
  useEffect(() => {
    if (isStandalonePreviewRoute()) return;
    return subscribePush<{ counts: Record<string, number>; failed?: Record<string, number> }>('inflightCounts', (p) => {
      const nextCounts = new Map(Object.entries(p.counts ?? {}));
      const nextFailed = new Map(Object.entries(p.failed ?? {}));
      setInflight((prev) => (sameShallowMap(prev, nextCounts) ? prev : nextCounts));
      setFailedDeliveries((prev) => (sameShallowMap(prev, nextFailed) ? prev : nextFailed));
    });
  }, []);

  // 会话行的四路隐藏刷新（全无 hook 事件，只能靠后端反查推）：
  // - pidAlive = 终端按钮图标——claude 进程被杀（关终端窗）没有 hook 事件，GET
  //   的值会卡死常绿；只补丁命中行，null 态（codex/新鲜会话）不进快照、不猜。
  // - interruptedAt = 已中断——ESC 打断后多数连 Stop 都不发，真相在转录里，不在
  //   快照里即已恢复（被新事件盖过）。
  // - terminal = 所在可见屏幕（列表分块）——pane 关了/换了屏幕同样没有 hook 事件。
  // - effort = 推理档位（对话面板 slider 的「最后已知」）——`/effort` 是内建命令，
  //   hook 域零事件、也不跑回合，事实只在转录里，靠后端 15s 快照帧补进来。
  //   四路共用一条落地路径：**先存后并**（见 rowPush），首屏列表没到时不丢帧。
  useEffect(() => {
    if (isStandalonePreviewRoute()) return;
    const land = (): void => setSessions((prev) => (prev ? applyRowPush(prev, rowPush.current) : prev));
    const offs = [
      subscribePush<{ alive?: Record<string, boolean> }>('sessionLiveness', (p) => {
        if (p.alive) rowPush.current.alive = p.alive;
        land();
      }),
      subscribePush<{ interrupted?: Record<string, number> }>('sessionInterrupt', (p) => {
        if (p.interrupted) rowPush.current.interrupted = p.interrupted;
        land();
      }),
      subscribePush<{
        terminals?: Record<string, SessionTerminal | null>;
        visibilities?: Record<string, 'visible' | 'hidden'>;
      }>('terminalTopology', (p) => {
        if (p.terminals) rowPush.current.terminal = p.terminals;
        if (p.visibilities) {
          const next = new Map(Object.entries(p.visibilities));
          setTerminalVisibility((prev) => (sameShallowMap(prev, next) ? prev : next));
        }
        land();
      }),
      subscribePush<{ efforts?: Record<string, string> }>('sessionEffort', (p) => {
        if (p.efforts) rowPush.current.effort = p.efforts;
        land();
      }),
      // 已读位置（跨终端共享）：别的终端打开会话标已读即推，本端提醒随之熄灭。
      subscribePush<{ sessionId?: string; lastReadEventId?: number | null }>('sessionRead', (p) => {
        if (!p?.sessionId) return;
        const id = p.sessionId;
        const readId = p.lastReadEventId ?? null;
        setSessions((prev) =>
          prev
            ? prev.map((s) =>
                s.sessionId === id && (s.lastReadEventId ?? null) !== readId
                  ? { ...s, lastReadEventId: readId }
                  : s,
              )
            : prev,
        );
      }),
      // 待答面绝对值快照（tracker 变化即推）：覆盖出现/作答/手动解除/中断摘面全路径。
      subscribePush<PendingQuestionEntry[]>('sessionQuestions', (entries) => {
        const next = new Map(entries.map((entry) => [entry.sessionId, entry]));
        setQuestions((prev) => (sameQuestions(prev, next) ? prev : next));
      }),
      // Web 终端实例锚点快照：pane 账里的陈旧实例 id 就此闭环（清死 pane / 换绑）。
      subscribePush<{ bySession?: Record<string, string> }>('webInstance', (p) => {
        if (p.bySession) reconcileWebInstances(p.bySession);
      }),
      // 活 headless 实例清单（值变才推）：启动条目随之出现/接替/退场——实例
      // 起/停、绑定落定都没有 hook 事件，这条帧是唯一信号。
      subscribePush<AgentInstancesSnapshot>('agentInstances', (p) => {
        setStartupInstances(p.instances ?? []);
        reconcileUnboundPanes(new Set((p.instances ?? []).map((inst) => inst.id)));
      }),
      // 仓库 git 快照（按 repoKey 共享）：手动刷新后同仓库的所有会话卡一起更新。
      subscribePush<{ repoKey?: string; summary?: SessionGitSummary | null }>('sessionGit', (p) => {
        if (!p?.repoKey) return;
        const repoKey = p.repoKey;
        const summary = p.summary ?? null;
        setSessions((prev) =>
          prev
            ? prev.map((row) =>
                (row.gitKey ?? row.git?.repoKey) === repoKey ? { ...row, git: summary } : row,
              )
            : prev,
        );
      }),
    ];
    return () => {
      for (const off of offs) off();
    };
  }, []);

  useEffect(() => {
    if (isStandalonePreviewRoute()) return;
    let timer: number | null = null;
    /** 这一拍里被事件动过的会话：只补这几行，其余行原样。 */
    const dirty = new Set<string>();
    /** 这一拍里有「不只是某条会话的事件」的帧（派发/待答/投递）⇒ 整套重拉一次。 */
    let wantFull = false;
    /** 兜底的全量节奏：补丁攒够这么久对一次全量（删会话、改标题没有事件信号）。 */
    const FULL_REFRESH_MIN_MS = 15_000;
    const flush = (): void => {
      timer = null;
      const ids = [...dirty];
      dirty.clear();
      const full = wantFull;
      wantFull = false;
      // pane 窗口只关心自己那条会话：整拍都收敛成一次行补丁，全量清单不在窄窗职责里。
      if (popupPaneMode()) {
        if (ids.length > 0) void patchRows(ids);
        return;
      }
      const known = new Set((sessionsRef.current ?? []).map((s) => s.sessionId));
      const missed =
        full ||
        sessionsRef.current === null ||
        // 没见过的会话 = 新会话的第一笔事件：整套重拉（新行得摆上去）
        ids.some((id) => !known.has(id)) ||
        Date.now() - lastFullAt.current >= FULL_REFRESH_MIN_MS;
      if (missed) {
        void refreshWithToast().then(() => {
          // API 数据已回，overlay 完成使命（started/finished 的行状态已落库）
          setOverlay((prev) => (prev.size === 0 ? prev : new Map()));
        });
      } else if (ids.length > 0) {
        void patchRows(ids);
      }
    };
    const refetch = (): void => {
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(flush, 500);
    };

    const onHook = (f: HookFrame): void => {
      switch (f.kind) {
        case 'event.ingested': {
          if (!f.sessionId) break;
          const sid = f.sessionId;
          // 后台子 agent 存活账：background_tasks 快照（Stop/SubagentStop 全带）
          // 整集对账——集合 = 快照中 running 的 id 减去本帧刚停的 agent（快照滞后
          // 一拍会把自己列成 running）；无快照的 SubagentStop 按 agent_id 兜底删除
          // （中间回合 stop 的 id 不在账上，删除为空操作）。spawn 出生、自身工具
          // 事件续期（顺带补录面板中途打开漏掉的）。
          if (f.backgroundTasks) {
            const stopped = f.agentId;
            const now = Date.now();
            const nextSession = new Map<string, number>();
            for (const task of f.backgroundTasks) {
              if (task.status === 'running' && task.id !== stopped) nextSession.set(task.id, now);
            }
            setSubagents((prev) => {
              const next = new Map(prev);
              if (nextSession.size) next.set(sid, nextSession);
              else next.delete(sid);
              return next;
            });
          } else if (f.eventType === 'SubagentStop' && f.agentId) {
            const dead = f.agentId;
            setSubagents((prev) => {
              const forSession = prev.get(sid);
              if (!forSession?.has(dead)) return prev;
              const nextSession = new Map(forSession);
              nextSession.delete(dead);
              const next = new Map(prev);
              if (nextSession.size) next.set(sid, nextSession);
              else next.delete(sid);
              return next;
            });
          } else if (f.spawnAgentId || f.agentId) {
            const alive = (f.spawnAgentId ?? f.agentId) as string;
            setSubagents((prev) => {
              const next = new Map(prev);
              const forSession = new Map(next.get(sid) ?? []);
              forSession.set(alive, Date.now());
              next.set(sid, forSession);
              return next;
            });
          }
          break;
        }
        case 'dispatch.started': {
          if (f.sessionId) setOverlay((prev) => new Map(prev).set(f.sessionId as string, 'running'));
          break;
        }
        case 'dispatch.finished': {
          if (!f.sessionId) break;
          setOverlay((prev) => {
            const next = new Map(prev);
            if (f.status === 'failed' || f.status === 'timeout') {
              next.set(f.sessionId as string, 'failed');
            } else {
              next.delete(f.sessionId as string); // succeeded → 交还 API 数据
            }
            return next;
          });
          break;
        }
        default:
          break;
      }
      // 只有会动「会话行 / 派发列表」的帧才值得重拉：dashboard.delta、metrics.snapshot、
      // narration/message/orchestration/watch 各域都有自己的按域订阅，与本总线无关——
      // 一律当全局变化会让首页每几秒整拉三路（sessions+dispatches+questions）。
      if (f.kind === 'event.ingested' && f.sessionId) dirty.add(f.sessionId);
      else if (f.kind === 'dispatch.started' || f.kind === 'dispatch.finished') wantFull = true;
      else return;
      refetch();
    };

    const off = subscribeHook(onHook);
    /** 失效帧 = 必须整套重拉（不是某几条会话的行补丁）：标 wantFull 走同一拍合并。 */
    const invalidate = (): void => {
      wantFull = true;
      refetch();
    };
    // 分享写操作（创建/重命名/吊销）→ shareCount/shareViewers 徽标过期：走
    // invalidate 总线触发同一条 refetch（徽标随下一拍会话列表刷新）
    const offShare = registerInvalidator('share.stats', invalidate);
    // 实例起/停/绑定落定（server onStatusChange）→ 会话域失效：列表与归档判据
    // 即时刷新（活实例不判收纳、真行 webInstance 锚随行下发）。
    const offSessions = registerInvalidator('sessions', invalidate);
    // 后台 shell 收尾无 hook 事件（output 标记/任务通知）：只补仍标 running shell 的行。
    const offActivity = registerInvalidator('sessionActivity', () => {
      const ids = (sessionsRef.current ?? [])
        .filter((s) => s.hasRunningShell === true)
        .map((s) => s.sessionId);
      if (ids.length === 0) return;
      for (const id of ids) dirty.add(id);
      refetch();
    });
    return () => {
      off();
      offShare();
      offSessions();
      offActivity();
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [patchRows, refresh]);

  const dispatchBySession = useMemo(() => {
    const m = new Map<string, HookDispatch[]>();
    for (const d of dispatches) {
      if (!d.sessionId) continue;
      const list = m.get(d.sessionId) ?? [];
      list.push(d);
      m.set(d.sessionId, list);
    }
    return m;
  }, [dispatches]);

  const statuses = useMemo(() => {
    const now = Date.now();
    const map = new Map<string, SessionStatus>();
    for (const s of sessions ?? []) {
      const mine = dispatchBySession.get(s.sessionId) ?? [];
      const latest = mine[0]; // 全局列表按 startedAt 倒序，首条最新
      // 后台子 agent 进行中（读取侧过期：10 分钟无该 agent 事件 = 失联兜底）
      const alive = subagents.get(s.sessionId);
      let hasRunningSubagent = false;
      if (alive) {
        for (const seenAt of alive.values()) {
          if (now - seenAt < STALE_SUBAGENT_MS) {
            hasRunningSubagent = true;
            break;
          }
        }
      }
      map.set(
        s.sessionId,
        deriveSessionStatus({
          lastSeenAt: s.lastSeenAt,
          // 服务端基线（listWithCounts）——不必为每个会话拉事件即可判「关闭」
          latestEventType: s.lastEventType ?? undefined,
          pidAlive: s.pidAlive ?? undefined,
          hasRunningDispatch: mine.some((d) => d.status === 'running'),
          hasRunningSubagent,
          hasRunningShell: s.hasRunningShell === true,
          latestDispatchFailed:
            latest !== undefined && (latest.status === 'failed' || latest.status === 'timeout'),
          lastTurnFailed: s.lastTurnFailed === true,
          overlay: overlay.get(s.sessionId),
          turnOpen: s.turnOpen,
          interruptedAt: s.interruptedAt ?? undefined,
          compaction: catalog.get(s.harness)?.compaction,
          transcriptGone: s.transcriptPresent === false,
          placeholder: s.placeholder === true,
          now,
        }),
      );
    }
    return map;
  }, [sessions, dispatchBySession, subagents, overlay, catalog]);

  const projectStats = useMemo(() => {
    const byProject = new Map<number, SessionRow[]>();
    const add = (s: SessionRow): void => {
      if (s.projectId == null) return;
      const list = byProject.get(s.projectId) ?? [];
      list.push(s);
      byProject.set(s.projectId, list);
    };
    for (const s of sessions ?? []) add(s);
    for (const s of startupEntries) add(s);
    const out = new Map<number, HarnessSessionCounts[]>();
    for (const [pid, list] of byProject)
      out.set(pid, countSessionsByHarness(list, statuses, catalog.order));
    return out;
  }, [sessions, startupEntries, statuses, catalog.order]);

  /** 分享角标（项目卡）：该项目下会话的分享数 / 观看数求和（行字段服务端派生）。 */
  const shareStats = useMemo(() => {
    const out = new Map<number, { shares: number; viewers: number }>();
    for (const s of sessions ?? []) {
      if (s.projectId == null) continue;
      const shares = s.shareCount ?? 0;
      const viewers = s.shareViewers ?? 0;
      if (shares === 0 && viewers === 0) continue;
      const cur = out.get(s.projectId) ?? { shares: 0, viewers: 0 };
      out.set(s.projectId, { shares: cur.shares + shares, viewers: cur.viewers + viewers });
    }
    return out;
  }, [sessions]);

  const refreshSession = useCallback(
    async (sessionId: string): Promise<void> => {
      await patchRows([sessionId]);
    },
    [patchRows],
  );

  const value = useMemo<SessionStatusValue>(
    () => ({
      sessions,
      archivedIds,
      archivedByProject,
      loadArchived,
      archivedOpen,
      setArchivedOpen,
      dispatches,
      statuses,
      projectStats,
      shareStats,
      error,
      inflight,
      failedDeliveries,
      questions,
      modelCatalog,
      settled,
      startupEntries,
      firstTurnHarnesses,
      refresh: refreshWithToast,
      refreshSession,
      terminalVisibility,
    }),
    [sessions, archivedIds, archivedByProject, loadArchived, archivedOpen, setArchivedOpen, dispatches, statuses, projectStats, shareStats, error, inflight, failedDeliveries, questions, modelCatalog, settled, startupEntries, firstTurnHarnesses, refreshWithToast, refreshSession, terminalVisibility],
  );

  statusSnapshot = value;
  useLayoutEffect(() => {
    for (const l of statusSnapshotSubs) l();
  }, [value]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

/** 全局会话状态总线读取口（必须在 SessionStatusProvider 内使用）。 */
export function useSessionStatus(): SessionStatusValue {
  const v = useContext(Ctx);
  if (!v) throw new Error('useSessionStatus must be used within SessionStatusProvider');
  return v;
}

/** 按选择器订阅状态总线：只在本组件选中的切片变化时重渲染，不随整份
 *  value（会话列表/辅助状态）变化被拖动。key 变化（如选择器开关）时强制重算。 */
export function useSessionStatusSelector<T>(
  select: (v: SessionStatusValue) => T,
  equal: (a: T, b: T) => boolean,
  key?: unknown,
): T {
  const cache = useRef<{ snap: SessionStatusValue; key: unknown; value: T } | null>(null);
  return useSyncExternalStore(subscribeStatusSnapshot, () => {
    const snap = statusSnapshot;
    if (!snap) throw new Error('useSessionStatusSelector must be used within SessionStatusProvider');
    const cur = cache.current;
    if (cur && cur.snap === snap && Object.is(cur.key, key)) return cur.value;
    if (cur && cur.snap === snap) {
      const next = select(snap);
      if (equal(cur.value, next)) {
        cache.current = { snap, key, value: cur.value };
        return cur.value;
      }
      cache.current = { snap, key, value: next };
      return next;
    }
    const next = select(snap);
    if (cur && equal(cur.value, next)) {
      cache.current = { snap, key, value: cur.value };
      return cur.value;
    }
    cache.current = { snap, key, value: next };
    return next;
  });
}

