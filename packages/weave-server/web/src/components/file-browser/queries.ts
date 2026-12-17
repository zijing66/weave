import { api, type ProjectFileListing } from '@/lib/api';

export const projectFilesQueryKey = (
  projectId: number,
  params: { dir?: string; q?: string; limit?: number; epoch?: number } = {},
) =>
  [
    'project-files',
    projectId,
    params.dir ?? '',
    params.q ?? '',
    params.limit ?? null,
    params.epoch ?? 0,
  ] as const;

export const projectFileTextQueryKey = (projectId: number, path: string) =>
  ['project-file-text', projectId, path] as const;

/** 拉一页项目文件清单；首拍带 fresh 时顺手预热索引（浏览走 readdir 不建账，
 *  第一次打搜索框才要等重建；重建已在飞时这发直接搭车）。 */
export async function fetchProjectFilesListing(
  projectId: number,
  params: { dir: string; q?: string; limit?: number; fresh?: boolean },
  signal: AbortSignal,
): Promise<ProjectFileListing> {
  const listing = await api.listProjectFiles(projectId, {
    dir: params.dir,
    q: params.q,
    limit: params.limit,
    fresh: params.fresh,
    signal,
  });
  if (params.fresh && !signal.aborted) {
    void api.listProjectFiles(projectId, { dir: params.dir, signal, fresh: true }).catch(() => {});
  }
  return listing;
}
