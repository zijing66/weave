import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, type ProjectFileEntry } from '@/lib/api';
import { cacheSet, DIR_CACHE_MAX, HOVER_LOAD_MS, TEXT_CACHE_MAX } from './helpers';
import { previewKindOf } from './preview-kind';
import { projectFilesQueryKey, projectFileTextQueryKey } from './queries';
import type { DirPreview, FilePreview } from './types';

export type { DirPreview, FilePreview } from './types';

/** 第三栏要读的东西：目录 → 子项列表，文本文件 → 正文；图片/iframe/下载型
 *  什么也不读（<img>/<iframe>/下载按钮自己取字节）。
 *  防抖 + 缓存：hover 换行与箭头连滑是高频动作，逐行打请求既慢又白烧。 */
export function useFilePreview({
  projectId,
  rootId = 'main',
  current,
  isTextFile = (entry) => previewKindOf(entry.name) === 'text',
}: {
  projectId: number;
  rootId?: string;
  current: ProjectFileEntry | undefined;
  /** 哪些文件条目需要拉正文（其余文件类型直接透传，不读正文）。 */
  isTextFile?: (entry: ProjectFileEntry) => boolean;
}): { settled: ProjectFileEntry | null; preview: FilePreview | null; sub: DirPreview | null } {
  const queryClient = useQueryClient();
  /** 第三栏内容按「已落定条目」渲染（VS Code 同款）：缓存命中/直取型立即落定，
   *  未命中驻留到点仍是选中才落定并发请求——驻留期间第三栏保留上一条内容，
   *  「读取中」只在真发请求的那拍出现，扫过行不闪加载。 */
  const [settled, setSettled] = useState<ProjectFileEntry | null>(null);
  /** 驻留到点比对用（effect 闭包里看不到新拍 state）：当前选中是否已换人。 */
  const selectedRef = useRef<ProjectFileEntry | null>(null);
  selectedRef.current = current ?? null;
  /** 目录列表 / 预览正文的本地缓存（箭头连滑时命中即出，不打请求）。 */
  const dirCache = useRef(new Map<string, { entries: ProjectFileEntry[]; total: number }>());
  const textCache = useRef(new Map<string, { text: string | null; truncated: boolean }>());
  const keyOf = (p: string): string => `${projectId}|${rootId}|${p}`;
  const isTextFileRef = useRef(isTextFile);
  isTextFileRef.current = isTextFile;

  useEffect(() => {
    const cur = current;
    if (!cur) {
      // 列表空/换目录/切项目清场：旧目录的内容不许挂在第三栏上
      setSettled(null);
      return;
    }
    const passthrough = cur.kind === 'file' && !isTextFileRef.current(cur);
    const cachedDir =
      cur.kind === 'dir'
        ? (dirCache.current.get(keyOf(cur.path)) ??
          queryClient.getQueryData(projectFilesQueryKey(projectId, { dir: cur.path, limit: 100 })))
        : undefined;
    const cachedText =
      cur.kind === 'file' && !passthrough
        ? (textCache.current.get(keyOf(cur.path)) ??
          queryClient.getQueryData(projectFileTextQueryKey(projectId, cur.path)))
        : undefined;
    if (passthrough || cachedDir || cachedText) {
      // 内容同拍可得：立即落定（高亮与第三栏内容同步换）
      setSettled(cur);
      return;
    }

    // 未命中：驻留到点这条仍是选中才落定（清旧内容 + 发请求）
    const timer = setTimeout(() => {
      // 驻留到点：这拍选中已换人（换行/换目录）就不动第三栏了
      if (cur !== selectedRef.current) return;
      setSettled(cur);
    }, HOVER_LOAD_MS);
    return () => clearTimeout(timer);
  }, [current, projectId, rootId, queryClient]);

  const path = settled?.path ?? '';
  const isDir = settled?.kind === 'dir';
  const isText = settled?.kind === 'file' && isTextFile(settled);
  const dirQuery = useQuery({
    queryKey: projectFilesQueryKey(projectId, { dir: path, limit: 100 }),
    queryFn: async ({ signal }) => {
      try {
        const listing = await api.listProjectFiles(projectId, { dir: path, limit: 100, signal });
        const value = { entries: listing.entries, total: listing.total };
        if (!signal.aborted) cacheSet(dirCache.current, keyOf(path), value, DIR_CACHE_MAX);
        return value;
      } catch (e) {
        if (signal.aborted) throw e;
        const value = { entries: [] as ProjectFileEntry[], total: 0 };
        cacheSet(dirCache.current, keyOf(path), value, DIR_CACHE_MAX);
        return value;
      }
    },
    enabled: isDir,
    staleTime: Infinity,
    retry: false,
  });
  const textQuery = useQuery({
    queryKey: projectFileTextQueryKey(projectId, path),
    queryFn: async ({ signal }) => {
      try {
        const value = await api.projectFileText(projectId, path, signal);
        if (!signal.aborted) cacheSet(textCache.current, keyOf(path), value, TEXT_CACHE_MAX);
        return value;
      } catch (e) {
        if (signal.aborted) throw e;
        const value = { text: null, truncated: false };
        cacheSet(textCache.current, keyOf(path), value, TEXT_CACHE_MAX);
        return value;
      }
    },
    enabled: isText,
    staleTime: Infinity,
    retry: false,
  });

  const dirValue = isDir ? (dirQuery.data ?? dirCache.current.get(keyOf(path))) : undefined;
  const textValue = isText ? (textQuery.data ?? textCache.current.get(keyOf(path))) : undefined;
  const sub: DirPreview | null =
    isDir && settled && dirValue ? { dir: settled.path, ...dirValue } : null;
  const preview: FilePreview | null =
    isText && settled && textValue ? { path: settled.path, ...textValue } : null;
  return { settled, preview, sub };
}
