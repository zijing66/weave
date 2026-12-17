import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, type HookDispatch, type HookEventRow } from '@/lib/api';
import { subscribeHook, type HookFrame } from '@/lib/sse';
import {
  buildLifecycleGroups,
  ORPHAN_GROUP_ID,
  type LifecycleGroup,
} from '@/components/tasks/build-lifecycle-groups';
import type { HarnessLifecycle } from '@weavecode/core/harness';
import { sessionModelOf } from './layout';

/**
 * 思维导图数据面：事件/派发/规则三路查询、SSE 帧驱动的防抖失效与新建指令
 * 闪烁、组切分、执行中组、会话 model——组件只消费派生结果。
 */
export function useMindmapData({
  projectId,
  sessionId,
  focusGroupId,
  focusGroup,
  lifecycle,
  running,
}: {
  projectId: number;
  sessionId: string;
  focusGroupId?: string;
  focusGroup?: LifecycleGroup;
  lifecycle: HarnessLifecycle | null;
  running?: boolean;
}) {
  const queryClient = useQueryClient();
  const eventsQuery = useQuery({
    queryKey: ['session-hooks', projectId, sessionId, 300],
    queryFn: () => api.listSessionHooks(projectId, sessionId, 300),
    staleTime: Infinity,
    retry: false,
  });
  const dispatchesQuery = useQuery({
    queryKey: ['hook-dispatches', 200],
    queryFn: () => api.listHookDispatches({ limit: 200 }),
    staleTime: Infinity,
    retry: false,
  });
  const rulesQuery = useQuery({
    queryKey: ['hooks-rules', 'project', projectId],
    queryFn: () => api.listHooksRules(projectId),
    staleTime: Infinity,
    retry: false,
  });
  const events: HookEventRow[] | null = eventsQuery.data ?? null;
  const dispatches: HookDispatch[] | null = dispatchesQuery.data ?? null;
  const ruleInfo = useMemo(
    () =>
      new Map(
        (rulesQuery.data ?? []).map((r) => [r.id, { name: r.name, handlerType: r.handler.type }]),
      ),
    [rulesQuery.data],
  );

  /** 新建指令入场闪烁的节点 key（900ms 摘除）。 */
  const [flashKey, setFlashKey] = useState<string | null>(null);
  const flashTimer = useRef<number | null>(null);
  const refreshTimer = useRef<number | null>(null);

  // SSE：指令帧 → 闪烁新建节点 + 500ms 防抖失效重拉（事件与指令一起刷新）。
  useEffect(() => {
    const onHook = (frame: HookFrame): void => {
      if (frame.kind === 'dispatch.created' && frame.dispatchId != null) {
        setFlashKey(`d:${frame.dispatchId}`);
        if (flashTimer.current) window.clearTimeout(flashTimer.current);
        flashTimer.current = window.setTimeout(() => setFlashKey(null), 900);
      }
      if (refreshTimer.current) window.clearTimeout(refreshTimer.current);
      refreshTimer.current = window.setTimeout(() => {
        void queryClient.invalidateQueries({ queryKey: ['session-hooks', projectId, sessionId] });
        void queryClient.invalidateQueries({ queryKey: ['hook-dispatches'] });
        void queryClient.invalidateQueries({ queryKey: ['hooks-rules', 'project', projectId] });
      }, 500);
    };
    const off = subscribeHook(onHook);
    return () => {
      off();
      if (flashTimer.current) window.clearTimeout(flashTimer.current);
      if (refreshTimer.current) window.clearTimeout(refreshTimer.current);
    };
  }, [projectId, sessionId, queryClient]);

  const groups = useMemo(() => {
    // 单组直传：调用方的组就是权威切片（含翻页加载的更早事件），
    // 不再按本组件自拉的最新 300 窗口重建——历史组 id 不在窗口内会过滤落空。
    if (focusGroupId && focusGroup) return [focusGroup];
    if (!events || !dispatches || !lifecycle) return [];
    const eventIds = new Set(events.map((e) => e.id));
    // 归本会话的指令 + 由本会话事件触发但尚未投送（sessionId null）的指令。
    // 服务端指令池按最新在前返回——归组前升序，组内子节点才与事件同为时间升序。
    const mine = dispatches
      .filter((d) => d.sessionId === sessionId || (d.eventId != null && eventIds.has(d.eventId)))
      .sort((a, b) => a.id - b.id);
    // 游离指令组不进视图（无生命周期从属、扰乱顺序——由任务「待派发」区承载）；
    // 头部满一整批（≥300）说明窗口从半截 turn 切开——此时的 preSession 组是
    // 上一 turn 尾巴的伪影，隐藏（翻到底才是真会话引导）。
    const headTruncated = events.length >= 300;
    const all = buildLifecycleGroups(events, mine, lifecycle).filter(
      (g) => g.id !== ORPHAN_GROUP_ID && !(g.preSession && headTruncated),
    );
    return focusGroupId ? all.filter((g) => g.id === focusGroupId) : all;
  }, [events, dispatches, sessionId, focusGroupId, focusGroup, lifecycle]);

  /** 执行中的组（仅最新组——历史 open 组是中断落库，不是进行中）。 */
  const runningGroups = useMemo<ReadonlySet<string>>(() => {
    const latest = groups[groups.length - 1];
    return running && latest ? new Set([latest.id]) : new Set<string>();
  }, [groups, running]);

  // 会话当前 model：最新一条 SessionStart.raw.model（无则不显示 tag）。
  const sessionModel = useMemo(() => {
    if (!events) return undefined;
    for (let i = events.length - 1; i >= 0; i--) {
      const m = sessionModelOf(events[i]!);
      if (m) return m;
    }
    return undefined;
  }, [events]);

  return { events, ruleInfo, groups, runningGroups, sessionModel, flashKey };
}
