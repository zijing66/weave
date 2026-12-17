import { useMemo, useState } from 'react';
import type { Harness } from '@weavecode/core/harness';
import type { SessionRow } from '@/lib/api';
import { filterSessionsByName } from '../SessionList';

export function useSessionFilters(
  projectSessions: SessionRow[] | null,
  startupEntries: readonly SessionRow[],
) {
  /** harness 筛选（'' = 全部）：只作用于列表与计数，不动选中态与右栏。 */
  const [harnessFilter, setHarnessFilter] = useState<Harness | ''>('');
  const sessions = useMemo(() => {
    if (projectSessions === null) return null;
    const keep = (s: SessionRow): boolean => harnessFilter === '' || s.harness === harnessFilter;
    return [...projectSessions.filter(keep), ...startupEntries.filter(keep)];
  }, [projectSessions, startupEntries, harnessFilter]);

  /** 会话名称过滤（前端子串匹配）：只作用于列表与计数，不动 `sessions`——选中、
      新建等待、终端跟移都按全量账走，过滤掉的行不会卡住它们。 */
  const [nameFilter, setNameFilter] = useState('');
  const visibleSessions = useMemo(
    () => (sessions === null ? null : filterSessionsByName(sessions, nameFilter)),
    [sessions, nameFilter],
  );

  return { harnessFilter, setHarnessFilter, nameFilter, setNameFilter, sessions, visibleSessions };
}
