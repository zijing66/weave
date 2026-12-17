import { useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, type ProjectRow } from '@/lib/api';
import {
  loadFileHistory,
  loadMergedFileHistory,
  type FileHistoryEntry,
} from '@/lib/file-history';

function groupHistoryDirs(
  history: FileHistoryEntry[],
  activeProjectId: number,
): Map<number, Set<string>> {
  const groups = new Map<number, Set<string>>();
  for (const e of history) {
    const pid = e.projectId ?? activeProjectId;
    if (!pid) continue;
    const dir = e.path.includes('/') ? e.path.slice(0, e.path.lastIndexOf('/')) : '';
    const set = groups.get(pid) ?? new Set<string>();
    set.add(dir);
    groups.set(pid, set);
  }
  return groups;
}

/** 面板开着才惰性校验：按各条目的父目录子树现查（一次拉 200 条够覆盖），
 *  全部回来才亮出死活（查完前按钮都可点——不因校验在途卡住跳转）。
 *  合并视图跨项目，逐条按自己的 projectId 查；键带项目前缀防同名路径串。 */
function useHistoryAlive({
  open,
  history,
  activeProjectId,
}: {
  open: boolean;
  history: FileHistoryEntry[];
  activeProjectId: number;
}) {
  const groups = useMemo(
    () => groupHistoryDirs(history, activeProjectId),
    [history, activeProjectId],
  );
  const key = history.map((e) => `${e.projectId ?? ''}:${e.path}`).join('|');
  const query = useQuery({
    queryKey: ['file-history-alive', activeProjectId, key],
    queryFn: async ({ signal }) => {
      const lists = await Promise.all(
        [...groups].map(async ([pid, dirs]) => {
          const dirLists = await Promise.all(
            [...dirs].map((d) =>
              api
                .listProjectFiles(pid, { dir: d, limit: 200, signal })
                .then((r) => r.entries.filter((x) => x.kind === 'file').map((x) => `${pid}:${x.path}`))
                .catch(() => [] as string[]),
            ),
          );
          return dirLists.flat();
        }),
      );
      return new Set(lists.flat());
    },
    enabled: open && groups.size > 0,
    staleTime: 0,
    gcTime: 0,
  });
  return open ? (query.data ?? null) : null;
}

export function useFileHistory({
  activeProjectId,
  historyOpen,
  allProjectsMode,
  projects,
}: {
  activeProjectId: number;
  historyOpen: boolean;
  allProjectsMode: boolean;
  projects?: ProjectRow[];
}) {
  const [history, setHistory] = useState<FileHistoryEntry[]>([]);
  const projectIdsKey = (projects ?? []).map((p) => p.id).join(',');
  /** 切项目（含弹窗初开）重读该项目的最近打开账；校验态一并作废。
   *  historyOpen 也在依赖里：面板挂载后写入的账（他处写桶 / 本弹窗早前会话）
   *  只有开面板那一拍重读才看得见——只认 activeProjectId 会永远显示旧 state。 */
  useEffect(() => {
    if (allProjectsMode) {
      setHistory(
        loadMergedFileHistory().map((e) => ({
          ...e,
          projectName: projects?.find((p) => p.id === e.projectId)?.name,
        })),
      );
    } else {
      setHistory(activeProjectId ? loadFileHistory(activeProjectId) : []);
    }
  }, [activeProjectId, historyOpen, allProjectsMode, projectIdsKey]);

  const alive = useHistoryAlive({ open: historyOpen, history, activeProjectId });
  return { history, setHistory, alive };
}
