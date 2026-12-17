import { useEffect, useMemo, useState } from 'react';
import type { PendingQuestionEntry, SessionRow } from '@/lib/api';
import { parseRoute } from '@/lib/route';
import { draftSessionIds, subscribeDraftChanges } from '@/components/tasks/draft-editor';
import { hasUpdateOf } from '@/components/tasks/conv-model';
import { isClosedSessionStatus, type SessionStatus } from '@/components/tasks/session-status';

/**
 * 项目卡信号派生：跨会话消息信号（失败红 > 在途 amber > 草稿 blue）、有更新
 * 会话的项目集、待答问题计数。数据源全是全局会话状态总线 + 本地草稿订阅。
 */
export function useProjectSignals({
  sessions,
  failedDeliveries,
  inflightCounts,
  statuses,
  questions,
  path,
}: {
  sessions: SessionRow[] | null;
  failedDeliveries: Map<string, number>;
  inflightCounts: Map<string, number>;
  statuses: Map<string, SessionStatus>;
  questions: Map<string, PendingQuestionEntry>;
  path: string;
}) {
  // 有未发送草稿的会话（真源在 sessionStorage，服务端一无所知）——与 SessionList
  // 同一套订阅（draft-editor 的变更事件），项目卡消息信号把草稿也折进同口径。
  const [draftIds, setDraftIds] = useState<Set<string>>(() => draftSessionIds());
  useEffect(() => {
    const sync = () => setDraftIds(draftSessionIds());
    sync();
    return subscribeDraftChanges(sync);
  }, []);

  /** projectId → 会话级消息信号汇总（会话行消息图标同款三态，一次只亮一档：
   *  失败红 > 在途 amber > 草稿 blue——跨会话按优先级取，不按遍历序覆盖）。 */
  const messageSignalByProject = useMemo(() => {
    const map = new Map<number, { kind: 'failed' | 'inflight' | 'draft'; n: number }>();
    const rank = { failed: 0, inflight: 1, draft: 2 } as const;
    for (const s of sessions ?? []) {
      if (s.projectId == null) continue;
      // 最新回合报错（服务端派生 lastTurnFailed）与投递失败同走 failed 档——
      // 项目卡红框同一套样式、且压过待答/在途/草稿（2026-12-13 用户裁决）。
      const failed =
        (failedDeliveries.get(s.sessionId) ?? 0) + (s.lastTurnFailed === true ? 1 : 0);
      const inflight = inflightCounts.get(s.sessionId) ?? 0;
      const kind: 'failed' | 'inflight' | 'draft' | null =
        failed > 0 ? 'failed' : inflight > 0 ? 'inflight' : draftIds.has(s.sessionId) ? 'draft' : null;
      if (!kind) continue;
      const n = kind === 'draft' ? 1 : failed > 0 ? failed : inflight;
      const prev = map.get(s.projectId);
      if (prev && rank[prev.kind] <= rank[kind]) {
        // 同档累加计数（draft 恒 1 不加），低档不顶高档
        if (prev.kind !== kind || kind === 'draft') continue;
        map.set(s.projectId, { kind, n: prev.n + n });
        continue;
      }
      map.set(s.projectId, { kind, n });
    }
    return map;
  }, [sessions, failedDeliveries, inflightCounts, draftIds]);

  /** 有「有更新」会话的项目（会话卡同判据：服务端已读位置早于最新助手回复；
   *  右栏正打开着的会话与已关闭的会话不算）。 */
  const hasUpdateByProject = useMemo(() => {
    const r = parseRoute(path);
    const openSessionId = r.kind === 'project' ? r.sessionId : null;
    const set = new Set<number>();
    for (const s of sessions ?? []) {
      if (s.projectId == null || s.sessionId === openSessionId) continue;
      if (isClosedSessionStatus(statuses.get(s.sessionId) ?? 'open')) continue;
      if (hasUpdateOf(s.lastReadEventId, s.lastMessageEventId)) set.add(s.projectId);
    }
    return set;
  }, [sessions, statuses, path]);

  /** projectId → 待答问题数（项目行边框预警用；与会话行问答图标同一份数据、
   *  同一个「不含收尾屏」口径）。 */
  const pendingQuestionsByProject = useMemo(() => {
    const counts = new Map<number, number>();
    for (const s of sessions ?? []) {
      const question = questions.get(s.sessionId);
      if (!question || s.projectId == null) continue;
      const n = question.questions.filter((q) => !q.submit).length;
      if (n > 0) counts.set(s.projectId, (counts.get(s.projectId) ?? 0) + n);
    }
    return counts;
  }, [sessions, questions]);

  return { messageSignalByProject, hasUpdateByProject, pendingQuestionsByProject };
}
