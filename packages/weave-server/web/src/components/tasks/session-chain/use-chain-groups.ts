import { useMemo } from 'react';
import type { HookDispatch, HookEventRow } from '@/lib/api';
import type { HarnessLifecycle } from '@weavecode/core/harness';
import {
  buildLifecycleGroups,
  ORPHAN_GROUP_ID,
  type LifecycleGroup,
} from '../build-lifecycle-groups';

/**
 * 事件链分组派生：按会话生命周期切组、过滤游离组与未翻完的伪引导组、
 * 展开组判定、搜索匹配（按组头可见文字过滤）。
 */
export function useChainGroups({
  events,
  sessionDispatches,
  lifecycle,
  olderExhausted,
  expandedGroupId,
  search,
}: {
  events: HookEventRow[];
  sessionDispatches: HookDispatch[];
  lifecycle: HarnessLifecycle | null;
  olderExhausted: boolean;
  expandedGroupId: string;
  search: string;
}) {
  const groups = useMemo(
    () =>
      lifecycle
        ? buildLifecycleGroups(events, sessionDispatches, lifecycle)
            .filter((g) => g.id !== ORPHAN_GROUP_ID)
            // 头部截断未翻完时，preSession 组是上一 turn 尾巴的窗口伪影——翻到底后才是真会话引导。
            .filter((g) => !(g.preSession && !olderExhausted))
        : [],
    [events, sessionDispatches, olderExhausted, lifecycle],
  );

  const activeGroupId = useMemo(() => {
    if (expandedGroupId && groups.some((g) => g.id === expandedGroupId)) return expandedGroupId;
    return null; // 默认全折叠：画布点击展开才按需挂载
  }, [groups, expandedGroupId]);

  /** 折叠条搜索：按组头可见文字（开组 prompt，缺失回落首事件类型）过滤。 */
  const query = search.trim().toLowerCase();
  const matchedGroups = useMemo(() => {
    if (!query) return null;
    return groups.filter(
      (g) => (g.prompt ?? (g.preSession ? '' : g.events[0]?.eventType ?? '')).toLowerCase().includes(query),
    );
  }, [groups, query]);

  return { groups, activeGroupId, matchedGroups, query };
}

export type { LifecycleGroup };
