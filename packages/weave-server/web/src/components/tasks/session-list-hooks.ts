import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, type SessionRow } from '@/lib/api';
import { hasUpdateOf } from './conv-model';
import { isClosedSessionStatus, type SessionStatus } from './session-status';
import { draftSessionIds, subscribeDraftChanges } from './draft-editor';
import {
  FLIP_DURATION_MS,
  RESORT_INTERVAL_MS,
  mergeNewRows,
  sameIds,
} from './session-list-model';

/** 有未发送草稿的会话（真源恒是 sessionStorage——草稿只在浏览器本地，服务端一无所知）。 */
export function useDraftSessionIds(): Set<string> {
  const [ids, setIds] = useState<Set<string>>(() => draftSessionIds());
  useEffect(() => {
    const sync = () =>
      setIds((prev) => {
        const next = draftSessionIds();
        // 成员没变就还回旧引用：写盘抖动不该带着整张列表重渲染
        return prev.size === next.size && [...next].every((id) => prev.has(id)) ? prev : next;
      });
    sync();
    return subscribeDraftChanges(sync);
  }, []);
  return ids;
}

/** 有更新会话的未读消息数（服务端按已读位置之后数对话消息；角标最多 99+）。 */
export function useUnreadCounts(
  sessions: readonly SessionRow[],
  selectedId: string | null,
  statuses: Map<string, SessionStatus>,
): Map<string, number> {
  const wanted = useMemo(() => {
    const out: Array<[string, number]> = [];
    for (const s of sessions) {
      if (s.sessionId === selectedId) continue;
      if (isClosedSessionStatus(statuses.get(s.sessionId) ?? 'open')) continue;
      if (hasUpdateOf(s.lastReadEventId, s.lastMessageEventId)) {
        out.push([s.sessionId, s.lastMessageEventId!]);
      }
    }
    return out.sort(([a], [b]) => (a < b ? -1 : 1));
  }, [sessions, selectedId, statuses]);
  const key = JSON.stringify(wanted);
  const query = useQuery({
    queryKey: ['sessions', 'unread-counts', key],
    queryFn: () => api.unreadCounts(wanted.map(([sid]) => sid)),
    enabled: wanted.length > 0,
    staleTime: 0,
    retry: false,
  });
  return useMemo(() => new Map(Object.entries(query.data ?? {})), [query.data]);
}

/**
 * 活动序门控（会话列表与全局总览共用）：ids 随事件流实时算，落地序只在
 * 「成员变化」或 RESORT_INTERVAL_MS 周期 tick 时取快照——两次快照之间顺序
 * 冻结（不随事件实时跳动），行内容仍实时刷新。resetKey 变化 = 换了一批成员
 * （过滤条件变了），立即采用新序，不做增量合并。入参 ids 需已按活动序排好。
 */
export function useActivityOrder(ids: readonly string[], resetKey?: string): readonly string[] {
  const idsRef = useRef(ids);
  idsRef.current = ids;
  const [applied, setApplied] = useState<readonly string[]>(ids);
  const keyRef = useRef(resetKey);

  // 成员增删（首载/新增/删除）→ 只增量落位：新行即时置顶、消失行即时移除，
  // 既有行保持相对序不动（不随会话更新重排）；活动序重排等周期 tick。
  useLayoutEffect(() => {
    if (keyRef.current !== resetKey) {
      keyRef.current = resetKey;
      setApplied(ids);
      return;
    }
    setApplied((prev) => {
      const next = mergeNewRows(prev, ids);
      return sameIds(prev, next) ? prev : next;
    });
  }, [ids, resetKey]);

  // 周期 tick：把攒下的活动变化统一落地；顺序没变就保持引用，不空转重渲染。
  useEffect(() => {
    const timer = window.setInterval(() => {
      setApplied((prev) => (sameIds(prev, idsRef.current) ? prev : idsRef.current));
    }, RESORT_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, []);

  return applied;
}

/**
 * 行位移动画（FLIP）：重排时行从旧位平滑滑到新位。每次 commit 量一遍各行的
 * offsetTop 存快照（布局位，不受进行中 transform 影响）；下一拍位移了的行先
 * 瞬时摆回旧位，再过渡回新位。行元素以 id 为键登记进 rowEls。
 */
export function useFlipRows<T extends HTMLElement>(rowEls: RefObject<Map<string, T>>): void {
  const rowTops = useRef(new Map<string, number>());
  useLayoutEffect(() => {
    const els = rowEls.current;
    if (els.size === 0) {
      rowTops.current = new Map();
      return;
    }
    const prev = rowTops.current;
    const tops = new Map<string, number>();
    const moved: Array<[T, number]> = [];
    for (const [id, el] of els) {
      const top = el.offsetTop;
      tops.set(id, top);
      const old = prev.get(id);
      if (old !== undefined && Math.abs(old - top) >= 1) moved.push([el, old - top]);
    }
    rowTops.current = tops;
    if (moved.length === 0) return;
    for (const [el] of moved) el.style.transition = 'none';
    for (const [el, delta] of moved) el.style.transform = `translateY(${delta}px)`;
    void moved[0]![0].offsetHeight; // 回流固化起始位，再开过渡
    for (const [el] of moved) {
      el.style.transition = `transform ${FLIP_DURATION_MS}ms cubic-bezier(0.2, 0, 0, 1)`;
      el.style.transform = '';
    }
  });
}
