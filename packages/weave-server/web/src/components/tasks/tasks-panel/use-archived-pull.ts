import { useQuery } from '@tanstack/react-query';
import type { SessionRow } from '@/lib/api';

/**
 * 选中的会话不在默认账上（已收纳——默认查询不含那批行）：补拉一拍收纳区。
 * 搜索/深链跳进来的旧会话靠它把行带回账上，`openConv` 才解得出 harness。
 * 未建档实例不触发（那是实例 id，不是收纳成员——白拉一拍）。
 */
export function useArchivedPull({
  selectedId,
  allSessions,
  startupEntries,
  loadArchived,
}: {
  selectedId: string | null;
  allSessions: SessionRow[] | null;
  startupEntries: readonly SessionRow[];
  loadArchived: () => Promise<void>;
}): void {
  const needed =
    selectedId != null &&
    allSessions !== null &&
    !allSessions.some((s) => s.sessionId === selectedId) &&
    !startupEntries.some((s) => s.sessionId === selectedId);
  useQuery({
    queryKey: ['archived-sessions-pull', selectedId],
    queryFn: () => loadArchived().then(() => true),
    enabled: needed,
    staleTime: Infinity,
    retry: false,
  });
}
