import { useEffect } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, type ProjectFileEntry } from '@/lib/api';
import { projectFilesQueryKey } from './queries';

/** 一条分栏列的数据：父级目录的条目清单（下层区域提前预览）。 */
export interface FinderCol {
  path: string;
  entries: ProjectFileEntry[];
  total: number;
  loading: boolean;
}

/** 父级列数据：`dir` 变化即取其父目录的条目。**数据优先来自层级递进本身**
 *  （`visited`——你路过每一层时主列表已经取过那份账），不为此单独发请求；
 *  只有深跳（搜索命中/面包屑直接落到深层）拿不到时才补一拍。
 *  缓存键带 projectId——全项目浏览器切项目时 `''` 这个键会撞。 */
export function useFinderColumns(
  projectId: number,
  dir: string,
  enabled: boolean,
  visited: React.MutableRefObject<Map<string, { entries: ProjectFileEntry[]; total: number }>>,
): FinderCol[] {
  const slash = dir.lastIndexOf('/');
  const parent = slash >= 0 ? dir.slice(0, slash) : '';
  const active = enabled && dir !== '';
  const key = `${projectId}:${parent}`;
  const cached = active ? visited.current.get(key) : undefined;
  const query = useQuery({
    queryKey: projectFilesQueryKey(projectId, { dir: parent }),
    queryFn: ({ signal }) => api.listProjectFiles(projectId, { dir: parent, signal }),
    enabled: active && !cached,
    staleTime: Infinity,
    retry: false,
  });
  useEffect(() => {
    if (!active || cached) return;
    if (query.data) {
      visited.current.set(key, { entries: query.data.entries, total: query.data.total });
    } else if (query.isError) {
      visited.current.set(key, { entries: [], total: 0 });
    }
  }, [active, cached, key, query.data, query.isError, visited]);

  if (!active) return [];
  const hit =
    cached ??
    (query.data
      ? { entries: query.data.entries, total: query.data.total }
      : query.isError
        ? { entries: [], total: 0 }
        : undefined);
  return [{ path: parent, entries: hit?.entries ?? [], total: hit?.total ?? 0, loading: !hit }];
}
