import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { SessionRow } from '@/lib/api';
import { useBackPop } from '@/lib/back-pop';
import { byActivity } from '../SessionList';
import type { SessionStatus } from '../session-status';
import { useArchivedPull } from './use-archived-pull';
import { consumeShareOpenIntent } from '@/lib/share-target';
import { consumeConvOpenIntent, useConvOpenIntent } from '@/lib/conv-text-filter-handoff';

export function useTaskSelection({
  projectId,
  initialSessionId,
  onSelectSession,
  sessions,
  statuses,
  allSessions,
  startupEntries,
  loadArchived,
  isDesktop,
}: {
  projectId: number;
  initialSessionId?: string;
  onSelectSession?: (sessionId: string | null) => void;
  sessions: SessionRow[] | null;
  statuses: Map<string, SessionStatus>;
  allSessions: SessionRow[] | null;
  startupEntries: readonly SessionRow[];
  loadArchived: () => Promise<void>;
  isDesktop: boolean;
}) {
  // <lg 两屏走查：列表态 ⇄ 右栏全屏态（点会话进、收起回），桌面恒双栏 inline。
  const [paneOpen, setPaneOpen] = useState(false);
  // 移动端返回键/侧滑 = 收起会话抽屉（`<lg` 点会话滑出的那块全屏右栏）
  useBackPop(paneOpen, () => {
    setPaneOpen(false);
    return true;
  });
  // 深链/跳转带入的会话直接作为初始选中（路由即真源）；不带入才留给列表就绪后
  // 的兜底去选最新。
  const [selectedId, setSelectedId] = useState<string | null>(initialSessionId ?? null);
  /** 已落过的三级位置（项目 + 会话）：本面板自己点出来的选中会经 URL 回写成同值 prop，
   *  按这份账认回声，免得每次点会话都重设一遍并闪高亮。 */
  const appliedSel = useRef<{ project: number; sessionId: string | null }>({
    project: projectId,
    sessionId: initialSessionId ?? null,
  });
  /** 全局总览跳转定位：该会话行高亮边框（3s 后移除）。 */
  const [highlightId, setHighlightId] = useState<string | null>(null);

  useArchivedPull({ selectedId, allSessions, startupEntries, loadArchived });

  /** 选中行的 harness（行后到 = 补拉完成/行补丁）：变了才重试挂对话。 */
  const selectedHarness = sessions?.find((s) => s.sessionId === selectedId)?.harness;

  /** 启动条目退场跟移：选中是未建档实例（sessionId = instanceId）且真行已出现
   *  → 选中切到真行。真行 = `webInstanceId` 与实例 id **精确相等**（服务端从实例
   *  绑定派生的锚）——同项目多开各绑各的，绝不按项目/harness/时间猜（猜会切到别人
   *  的会话）。**不拿条目在不在当闸**：绑定落定那一拍条目恰被剔除（anchored /
   *  harnessSessionId 任一先到都摘条目），拿它当闸跟移永不触发，移动端卡死在
   *  wvi-* 抽屉（2026-12-12 用户实测）。 */
  const startupSelected = startupEntries.find((s) => s.sessionId === selectedId);
  const promotedId = useMemo(() => {
    if (!selectedId) return null;
    return (allSessions ?? []).find((s) => s.webInstanceId === selectedId)?.sessionId ?? null;
  }, [selectedId, allSessions]);
  useEffect(() => {
    if (promotedId && promotedId !== selectedId) {
      setSelectedId(promotedId);
      // <lg 真行落地才弹右栏：启动期不提前弹空对话
      if (!isDesktop) setPaneOpen(true);
    }
  }, [promotedId, selectedId, isDesktop]);

  // 三级位置从外面变（深链 / 前进后退 / 全局总览跳转）才落：换项目必落，同项目同值 = 回声
  useEffect(() => {
    const next = initialSessionId ?? null;
    const prev = appliedSel.current;
    if (prev.project === projectId && prev.sessionId === next) return;
    appliedSel.current = { project: projectId, sessionId: next };
    setSelectedId(next);
    // 跳转带入的会话不自动开事件链 drawer（drawer 只由点会话进入），
    // 会话行高亮边框 3s 指位后移除。
    if (next) {
      setHighlightId(next);
      window.setTimeout(() => setHighlightId((cur) => (cur === next ? null : cur)), 3000);
    }
  }, [projectId, initialSessionId]);

  // 系统分享落地页选中会话后，移动端要直接展开该会话的右栏抽屉。
  useEffect(() => {
    if (!selectedId) return;
    if (!consumeShareOpenIntent(selectedId)) return;
    if (!isDesktop) setPaneOpen(true);
  }, [selectedId, isDesktop]);

  // 全局搜索聊天命中跳转：移动端同样直接展开会话抽屉（右边对话区）。
  const searchOpenIntent = useConvOpenIntent(selectedId);
  useEffect(() => {
    if (!selectedId || !searchOpenIntent) return;
    consumeConvOpenIntent(selectedId);
    if (!isDesktop) setPaneOpen(true);
  }, [selectedId, isDesktop, searchOpenIntent]);

  // 会话列表就绪后补默认选中（初始选中会话优先；用户点击后 prev 非空，不再覆盖）。
  // 「最新」= 活动序第一条（lastSeenAt 倒序），与服务端列表的 created_at 序区分。
  useEffect(() => {
    setSelectedId(
      (prev) =>
        prev ??
        sessions?.slice().sort((a, b) => byActivity(a, b, statuses))[0]?.sessionId ??
        null,
    );
  }, [sessions, statuses]);

  const applySelection = useCallback(
    (sessionId: string): void => {
      setSelectedId(sessionId);
      appliedSel.current = { project: projectId, sessionId };
      onSelectSession?.(sessionId);
    },
    [projectId, onSelectSession],
  );
  const clearSelection = useCallback((): void => {
    setSelectedId(null);
    appliedSel.current = { project: projectId, sessionId: null };
    onSelectSession?.(null);
  }, [projectId, onSelectSession]);

  /** 抽屉头用的选中行/状态（原链态块残留的读侧，链本体已拆 SessionChainPanel）。
   *  按列表账查：选中的可能是启动条目（未建档实例），它不在真实会话行里。 */
  const selectedRow = sessions?.find((s) => s.sessionId === selectedId);
  const activeStatus = statuses.get(selectedId ?? '') ?? 'open';

  return {
    selectedId,
    setSelectedId,
    paneOpen,
    setPaneOpen,
    highlightId,
    promotedId,
    startupSelected,
    selectedHarness,
    selectedRow,
    activeStatus,
    applySelection,
    clearSelection,
  };
}
