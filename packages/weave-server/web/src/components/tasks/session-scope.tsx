/**
 * 单会话状态域（弹出窗 pane 专用）：一扇对话 pane 自持本会话的行、派生状态、
 * 待答问题与模型目录，与全局 session-status-store 结构隔离——pane 之间互不影响
 * （共享快照、别的 pane 的会话、整窗重拉都够不着这里），SSE 仍是唯一事件源，
 * 隔离只在分发层。数据面：
 * - 首拉 `listSessions(undefined, [sessionId])`（与 patchRows 同形，载荷最小）；
 * - push 补丁帧（liveness/interrupt/terminal/effort）只取本会话键，行合并走
 *   既有 `applyRowPush`（interrupted「缺键=恢复」等判据只此一份）；
 * - `event.ingested` 只认本会话，防抖后单会话行补丁，落地即清 overlay
 *   （同全局「API 数据已回、overlay 完成使命」语义）；
 * - 子 agent 存活账同全局判据（STALE_SUBAGENT_MS），照 event.ingested 收窄到本会话。
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  api,
  type PendingQuestionEntry,
  type SessionGitSummary,
  type SessionRow,
} from '@/lib/api';
import type { ModelAliasTarget } from '@weavecode/harness';
import { registerInvalidator, subscribeHook, subscribePush, type HookFrame } from '@/lib/sse';
import { useHarnessCatalog } from '@/lib/harness-catalog';
import { applyRowPush, type RowPushPatch } from './session-status-store';
import {
  deriveSessionStatus,
  STALE_SUBAGENT_MS,
  type SessionStatus,
} from './session-status';

/** 本窗 pane 的状态域：行 / 派生状态 / 待答 / 目录，外加补拍入口。 */
export interface SessionScopeValue {
  /** 本会话行；null = 还没拉到。 */
  sessionRow: SessionRow | null;
  /** 首拉已响应过至少一拍（含失败）——sessionGone 判据的前置。 */
  settled: boolean;
  /** 最近一次拉取失败的原因（成功即清）；空 = 无错。 */
  fetchError: string | null;
  status: SessionStatus | undefined;
  question: PendingQuestionEntry | null;
  modelCatalog: Record<string, ModelAliasTarget[]>;
  /** 手动/回前台补拍：重拉本会话行 + modelCatalog。 */
  refreshRow: () => Promise<void>;
}

const Ctx = createContext<SessionScopeValue | null>(null);

export function SessionScopeProvider({
  sessionId,
  children,
}: {
  sessionId: string;
  children: ReactNode;
}) {
  const catalog = useHarnessCatalog();
  const [row, setRow] = useState<SessionRow | null>(null);
  const [settled, setSettled] = useState(false);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [question, setQuestion] = useState<PendingQuestionEntry | null>(null);
  const [modelCatalog, setModelCatalog] = useState<Record<string, ModelAliasTarget[]>>({});
  const [overlay, setOverlay] = useState<SessionStatus | null>(null);
  /** 在途 push 补丁（先存后并）：行没到时先存着，落地即并上——不丢帧。 */
  const rowPush = useRef<RowPushPatch>({});
  /** 本会话子 agent 存活账（agentId → 最近事件时刻）。 */
  const [subagents, setSubagents] = useState<Map<string, number>>(new Map());
  const timerRef = useRef<number | null>(null);

  const applyRows = useCallback((rows: SessionRow[]): SessionRow | null => rows[0] ?? null, []);

  const fetchRow = useCallback(async (): Promise<void> => {
    try {
      const r = await api.listSessions(undefined, [sessionId]);
      const next = applyRows(applyRowPush(r.sessions, rowPush.current));
      setRow(next);
      setModelCatalog(r.modelCatalog ?? {});
      setFetchError(null);
      // 行补丁落地 = API 事实已回，overlay 完成使命（同全局语义）
      setOverlay(null);
    } catch (e) {
      setFetchError(e instanceof Error ? e.message : String(e));
    } finally {
      setSettled(true);
    }
  }, [sessionId, applyRows]);

  // 首拉（provider 挂载即跑；ConversationPane 的同款请求整体移到这里）。
  useEffect(() => {
    setRow(null);
    setSettled(false);
    setFetchError(null);
    setOverlay(null);
    setSubagents(new Map());
    void fetchRow();
  }, [sessionId, fetchRow]);

  const status = useMemo<SessionStatus | undefined>(() => {
    if (!row) return undefined;
    const now = Date.now();
    let hasRunningSubagent = false;
    for (const seenAt of subagents.values()) {
      if (now - seenAt < STALE_SUBAGENT_MS) {
        hasRunningSubagent = true;
        break;
      }
    }
    return deriveSessionStatus({
      lastSeenAt: row.lastSeenAt,
      latestEventType: row.lastEventType ?? undefined,
      pidAlive: row.pidAlive ?? undefined,
      hasRunningDispatch: false,
      hasRunningSubagent,
      hasRunningShell: row.hasRunningShell === true,
      lastTurnFailed: row.lastTurnFailed === true,
      overlay: overlay ?? undefined,
      turnOpen: row.turnOpen,
      interruptedAt: row.interruptedAt ?? undefined,
      compaction: catalog.get(row.harness)?.compaction,
      transcriptGone: row.transcriptPresent === false,
      now,
    });
  }, [row, overlay, subagents, catalog]);

  // 后台 shell 收尾无 hook 事件：活动指纹失效即补拉本会话行。
  useEffect(() => {
    if (!row?.hasRunningShell) return;
    return registerInvalidator('sessionActivity', () => {
      void fetchRow();
    });
  }, [row?.hasRunningShell, fetchRow]);

  // push 补丁帧：只取本会话键（先存后并，行已在则立即并上）。
  useEffect(() => {
    const land = (): void => {
      setRow((prev) => (prev ? (applyRowPush([prev], rowPush.current)[0] ?? prev) : prev));
    };
    const offs = [
      subscribePush<{ alive?: Record<string, boolean> }>('sessionLiveness', (p) => {
        if (!p.alive || p.alive[sessionId] === undefined) return;
        rowPush.current.alive = { [sessionId]: p.alive[sessionId] };
        land();
      }),
      subscribePush<{ interrupted?: Record<string, number> }>('sessionInterrupt', (p) => {
        if (!p.interrupted) return;
        rowPush.current.interrupted = { [sessionId]: p.interrupted[sessionId] ?? null };
        land();
      }),
      subscribePush<{
        terminals?: Record<string, SessionRow['terminal']>;
        visibilities?: Record<string, 'visible' | 'hidden'>;
      }>('terminalTopology', (p) => {
        if (!p.terminals) return;
        const t = p.terminals[sessionId];
        if (t === undefined) return;
        rowPush.current.terminal = { [sessionId]: t };
        land();
      }),
      subscribePush<{ efforts?: Record<string, string> }>('sessionEffort', (p) => {
        if (!p.efforts || p.efforts[sessionId] === undefined) return;
        rowPush.current.effort = { [sessionId]: p.efforts[sessionId] };
        land();
      }),
      // 待答面绝对值快照：过滤出本会话条目（消失 → null）。
      subscribePush<PendingQuestionEntry[]>('sessionQuestions', (entries) => {
        setQuestion(entries.find((entry) => entry.sessionId === sessionId) ?? null);
      }),
      // 仓库 git 快照更新（按 repoKey 共享，同仓库卡片同步）。
      subscribePush<{ repoKey?: string; summary?: SessionGitSummary | null }>('sessionGit', (p) => {
        if (!p?.repoKey) return;
        const repoKey = p.repoKey;
        const summary = p.summary ?? null;
        setRow((prev) => (prev && (prev.gitKey ?? prev.git?.repoKey) === repoKey ? { ...prev, git: summary } : prev));
      }),
    ];
    return () => {
      for (const off of offs) off();
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, [sessionId]);

  // 帧驱动行补丁：event.ingested 只认本会话，防抖 500ms 后单会话行补丁；
  // dispatch.started/finished 只对本会话置/清 overlay。
  useEffect(() => {
    const onHook = (f: HookFrame): void => {
      if (f.sessionId !== sessionId) return;
      if (f.kind === 'dispatch.started') {
        setOverlay('running');
        return;
      }
      if (f.kind === 'dispatch.finished') {
        setOverlay(f.status === 'failed' || f.status === 'timeout' ? 'failed' : null);
        return;
      }
      if (f.kind !== 'event.ingested') return;
      // 子 agent 存活账（照全局判据收窄到本会话）。
      if (f.backgroundTasks) {
        const stopped = f.agentId;
        const now = Date.now();
        const next = new Map<string, number>();
        for (const task of f.backgroundTasks) {
          if (task.status === 'running' && task.id !== stopped) next.set(task.id, now);
        }
        setSubagents(next.size ? next : new Map());
      } else if (f.eventType === 'SubagentStop' && f.agentId) {
        setSubagents((prev) => {
          if (!prev.has(f.agentId as string)) return prev;
          const next = new Map(prev);
          next.delete(f.agentId as string);
          return next;
        });
      } else if (f.spawnAgentId || f.agentId) {
        const alive = (f.spawnAgentId ?? f.agentId) as string;
        setSubagents((prev) => new Map(prev).set(alive, Date.now()));
      }
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        void fetchRow();
      }, 500);
    };
    return subscribeHook(onHook);
  }, [sessionId, fetchRow]);

  const value = useMemo<SessionScopeValue>(
    () => ({
      sessionRow: row,
      settled,
      fetchError,
      status,
      question,
      modelCatalog,
      refreshRow: fetchRow,
    }),
    [row, settled, fetchError, status, question, modelCatalog, fetchRow],
  );

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

/** 本窗 pane 会话域读取口（必须在 SessionScopeProvider 内使用）。 */
export function useSessionScope(): SessionScopeValue {
  const v = useContext(Ctx);
  if (!v) throw new Error('useSessionScope must be used within SessionScopeProvider');
  return v;
}

/** 缝合处用：provider 内返回域值，provider 外（嵌入态）返回 null——两 hook 都调用
 *  再择值，SessionMessages 不做条件 hooks。 */
export function useSessionScopeOrNull(): SessionScopeValue | null {
  return useContext(Ctx);
}
