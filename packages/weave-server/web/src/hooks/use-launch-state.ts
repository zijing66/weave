import { useCallback, useEffect, useRef, useState } from 'react';
import { api, type LaunchStateEntry } from '@/lib/api';
import { registerInvalidator } from '@/lib/sse';

/**
 * launch 条目状态（2026-12-10 计划 §4/§5）：数据面 = GET /launch/state + 既有
 * sessions 失效帧（instance.exited 不在 SSE 帧上——它只走 per-instance 终端 WS，
 * supervisor 起停只触发 sessions 域失效）。
 *
 * starting 瞬态 = hook 层 optimistic 账（不放弹层组件——弹层开关即重挂，optimistic
 * 账会丢）：run 返回即本地插 starting 行，下一拍 state 含它则被真行顶掉、不含
 * （spawn 秒败）则超时兜底转 failed 提示。镜像 session-status-store 的 overlay 模式。
 */

const OPTIMISTIC_TTL_MS = 15_000;

interface OptimisticRow {
  entryId: string;
  instanceId: string;
  at: number;
}

export interface UseLaunchStateResult {
  entries: LaunchStateEntry[];
  loading: boolean;
  /** run 成功后调用：插 optimistic starting 行 + 立即重拉一次（external 臂
   *  立即可见；web 臂靠重拉 + 下一拍快照）。返回 instanceId 给调用方开 pane。 */
  noteRun: (entryId: string, instanceId: string) => void;
  /** optimistic 行超时未接上真行时的失败提示（组件层 toast 用）。 */
  failedEntryIds: Set<string>;
  refresh: () => void;
}

export function useLaunchState(projectId: number | null): UseLaunchStateResult {
  const [entries, setEntries] = useState<LaunchStateEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [failedEntryIds, setFailedEntryIds] = useState<Set<string>>(new Set());
  const optimistic = useRef<Map<string, OptimisticRow>>(new Map());
  const projectRef = useRef(projectId);
  projectRef.current = projectId;

  const refresh = useCallback(() => {
    const pid = projectRef.current;
    if (pid == null) return;
    setLoading(true);
    api
      .launchState(pid)
      .then((r) => {
        setEntries(r.entries);
        // optimistic 行接上真行（同 instanceId 出现在 state 里）即摘。
        const stateIds = new Set(r.entries.flatMap((e) => e.history.map((h) => h.id)));
        for (const [key, row] of optimistic.current) {
          if (stateIds.has(row.instanceId)) optimistic.current.delete(key);
        }
        setFailedEntryIds(new Set());
      })
      .catch(() => {})
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    if (projectId == null) return;
    refresh();
    // 实例起/停即时驱动会话域失效（supervisor onStatusChange → dataBus sessions）：
    // 挂同一失效帧拉一次 state——零新 DataKey，instance.exited 的 SSE 缺口由它兜。
    return registerInvalidator('sessions', () => {
      // optimistic 超时兜底：TTL 内没接上真行 = spawn 秒败，报 failed。
      const now = Date.now();
      const expired: string[] = [];
      for (const [key, row] of optimistic.current) {
        if (now - row.at > OPTIMISTIC_TTL_MS) {
          optimistic.current.delete(key);
          expired.push(row.entryId);
        }
      }
      if (expired.length > 0) {
        setFailedEntryIds(new Set(expired));
      }
      refresh();
    });
  }, [projectId, refresh]);

  const noteRun = useCallback((entryId: string, instanceId: string) => {
    optimistic.current.set(instanceId, { entryId, instanceId, at: Date.now() });
    refresh();
  }, [refresh]);

  return { entries, loading, noteRun, failedEntryIds, refresh };
}
