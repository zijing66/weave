import { useCallback, useEffect, useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, type SessionRow } from '@/lib/api';
import { sessionLabel } from '@/lib/hook-payload';
import { useToast } from '@/components/Toast';
import { useT } from '@/i18n/I18nProvider';

/** 对话附件存储清理面：统计查询、按会话钻取与清理动作。 */
export function useStorageCleanup({ open }: { open: boolean }) {
  const t = useT();
  const { show } = useToast();
  const queryClient = useQueryClient();
  /** 对话附件存储：总览账 + 无引用件预告 + 按会话用量（打开时拉一次，清理后重拉）。 */
  const overviewQuery = useQuery({
    queryKey: ['uploads-overview'],
    queryFn: () => api.getUploadsOverview(),
    enabled: open,
    staleTime: 0,
    retry: false,
  });
  const unrefQuery = useQuery({
    queryKey: ['uploads-unreferenced'],
    queryFn: () => api.getUnreferencedUploads(),
    enabled: open,
    staleTime: 0,
    retry: false,
  });
  const usageQuery = useQuery({
    queryKey: ['uploads-usage'],
    queryFn: () => api.getUploadsUsage(),
    enabled: open,
    staleTime: 0,
    retry: false,
  });
  const sessionsQuery = useQuery({
    queryKey: ['sessions'],
    queryFn: () => api.listSessions(),
    enabled: open,
    staleTime: 0,
    retry: false,
  });
  /** 渲染块 fragment 的统计面（weave 自己的落点；与上传件分开算）。 */
  const vizQuery = useQuery({
    queryKey: ['visualization-stats'],
    queryFn: () => api.getVisualizationStats(),
    enabled: open,
    staleTime: 0,
    retry: false,
  });
  const overview = overviewQuery.data ?? null;
  const unref = unrefQuery.data ?? null;
  const usage = usageQuery.data?.sessions ?? [];
  const sessionTitles = useMemo(
    () =>
      new Map(
        (sessionsQuery.data?.sessions ?? []).map((s: SessionRow) => [
          s.sessionId,
          sessionLabel(s.title, s.sessionId),
        ]),
      ),
    [sessionsQuery.data],
  );
  const vizStats = vizQuery.data ?? null;
  /** 按会话多选清理的勾选集；展开钻取的会话 id（null = 全收起）。 */
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [expanded, setExpanded] = useState<string | null>(null);
  /** 展开会话的单件清单（懒加载：展开才拉）。 */
  const detailQuery = useQuery({
    queryKey: ['session-uploads', expanded],
    queryFn: () => api.getSessionUploads(expanded!),
    enabled: open && expanded !== null,
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });
  const detail = detailQuery.data ?? null;
  /** 钻取层里勾选的单件 id 集。 */
  const [detailChecked, setDetailChecked] = useState<Set<string>>(new Set());
  /** 按天勾选的自定义天数（改值即自动勾选更早的项）。 */
  const [olderDays, setOlderDays] = useState(7);
  /** 清理进行中（进度 = 已清 / 预告数）；确认弹窗的目标（null = 关着）。 */
  const [cleaning, setCleaning] = useState<{ done: number; total: number } | null>(null);
  const [confirmClean, setConfirmClean] = useState<'unref' | string | null>(null);

  useEffect(() => {
    if (!open) return;
    setChecked(new Set());
    setExpanded(null);
    setDetailChecked(new Set());
  }, [open]);

  const invalidateStorage = useCallback(async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['uploads-overview'] }),
      queryClient.invalidateQueries({ queryKey: ['uploads-unreferenced'] }),
      queryClient.invalidateQueries({ queryKey: ['uploads-usage'] }),
      queryClient.invalidateQueries({ queryKey: ['sessions'] }),
    ]);
  }, [queryClient]);

  /** 展开某会话：拉单件清单（懒加载），收起即清。 */
  const toggleExpand = useCallback((sessionId: string): void => {
    setExpanded((cur) => (cur === sessionId ? null : sessionId));
    setDetailChecked(new Set());
  }, []);

  /** 按天自动勾选：创建时刻早于 now − n 天的项替换当前勾选集。 */
  const selectOlderThan = useCallback(
    (days: number): void => {
      if (!detail) return;
      const cutoff = Date.now() - days * 86400_000;
      setDetailChecked(
        new Set(detail.uploads.filter((a) => new Date(a.createdAt).getTime() <= cutoff).map((a) => a.id)),
      );
    },
    [detail],
  );

  /** 钻取层按 ids 删（单件或图/文件分组勾选），完了重拉清单与总账。 */
  const runRemoveIds = useCallback(
    async (ids: readonly string[]): Promise<void> => {
      if (ids.length === 0) return;
      setCleaning({ done: 0, total: ids.length });
      try {
        const r = await api.removeUploads(ids);
        show('success', t('settings.cleanUnrefDone', { n: r.removed }));
        setDetailChecked(new Set());
        if (expanded) {
          await queryClient.invalidateQueries({ queryKey: ['session-uploads', expanded] });
        }
        await invalidateStorage();
      } catch (e) {
        show('error', t('settings.cleanFailed', { error: String(e) }));
      } finally {
        setCleaning(null);
      }
    },
    [expanded, invalidateStorage, queryClient, show, t],
  );

  /** 批量清勾选的会话（逐会话走既有 DELETE，进度按会话数推进）。 */
  const runCleanupChecked = useCallback(async (): Promise<void> => {
    const ids = [...checked];
    if (ids.length === 0) return;
    setCleaning({ done: 0, total: ids.length });
    let removed = 0;
    try {
      for (const sessionId of ids) {
        const r = await api.deleteSessionUploads(sessionId);
        removed += r.removed;
        setCleaning((c) => (c ? { ...c, done: c.done + 1 } : c));
      }
      show('success', t('settings.cleanBatchDone', { n: removed }));
      setChecked(new Set());
      await invalidateStorage();
    } catch (e) {
      show('error', t('settings.cleanFailed', { error: String(e) }));
      await invalidateStorage();
    } finally {
      setCleaning(null);
    }
  }, [checked, invalidateStorage, show, t]);

  /** 一键清无引用件：确认后逐条清（进度按预告数推进），完了重拉统计。 */
  const runCleanupUnref = useCallback(async (): Promise<void> => {
    const total = unref?.count ?? 0;
    setCleaning({ done: 0, total });
    try {
      const r = await api.cleanupUnreferencedUploads();
      show('success', t('settings.cleanUnrefDone', { n: r.removed }));
    } catch (e) {
      show('error', t('settings.cleanFailed', { error: String(e) }));
    } finally {
      setCleaning(null);
      void invalidateStorage();
    }
  }, [unref, invalidateStorage, show, t]);

  /** 清无引用的渲染块 fragment：有引用的保留（历史气泡不破图），完了重拉统计。 */
  const runCleanupVisualizations = useCallback(async (): Promise<void> => {
    setCleaning({ done: 0, total: 1 });
    try {
      const r = await api.cleanupVisualizations();
      show('success', t('settings.cleanVisualizationsDone', { n: r.removed }));
    } catch (e) {
      show('error', t('settings.cleanFailed', { error: String(e) }));
    } finally {
      setCleaning(null);
      void queryClient.invalidateQueries({ queryKey: ['visualization-stats'] });
    }
  }, [queryClient, show, t]);

  /** 按会话清：确认后删该会话全部随附件，完了重拉统计。 */
  const runCleanupSession = useCallback(
    async (sessionId: string): Promise<void> => {
      setCleaning({ done: 0, total: 1 });
      try {
        const r = await api.deleteSessionUploads(sessionId);
        show('success', t('settings.cleanSessionDone', { n: r.removed }));
      } catch (e) {
        show('error', t('settings.cleanFailed', { error: String(e) }));
      } finally {
        setCleaning(null);
        void invalidateStorage();
      }
    },
    [invalidateStorage, show, t],
  );

  // 只有存储账目要等统计返回来（扫面板两枪）；其余分段字段都有兜底值，直出。
  const storageLoading = overview === null || unref === null;

  return {
    overview,
    unref,
    vizStats,
    usage,
    sessionTitles,
    checked,
    setChecked,
    expanded,
    detail,
    detailChecked,
    setDetailChecked,
    olderDays,
    setOlderDays,
    cleaning,
    confirmClean,
    setConfirmClean,
    storageLoading,
    toggleExpand,
    selectOlderThan,
    runRemoveIds,
    runCleanupChecked,
    runCleanupUnref,
    runCleanupVisualizations,
    runCleanupSession,
  };
}
