import { useCallback, useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { DragEndEvent } from '@dnd-kit/core';
import {
  api,
  type AssetAgent,
  type SegmentKey,
  type StatuslineConfig,
  type StatuslineSegment,
} from '@/lib/api';
import { registerInvalidator } from '@/lib/sse';
import { useT } from '@/i18n/I18nProvider';
import {
  addRowConfig,
  dragSegmentsConfig,
  patchConfig,
  placeKeyInLineConfig,
  removeRowConfig,
  switchKeyInLineConfig,
  unplaceFromLineConfig,
  updateSegment,
  type SaveState,
} from './statusline-model';

/** 状态栏配置的查询、草稿、自动保存与行/块编辑动作。 */
export function useStatuslineConfig({
  projectId,
  initialTab = 'project',
  harness,
}: {
  projectId: number;
  initialTab?: 'project' | 'global';
  harness?: AssetAgent;
}) {
  const isGlobal = initialTab === 'global';
  const t = useT();
  const queryClient = useQueryClient();
  const statusQuery = useQuery({
    queryKey: ['statusline', isGlobal ? 'global' : projectId, harness ?? null],
    queryFn: async () => {
      if (isGlobal) {
        const r = await api.getGlobalStatusline(harness);
        return { config: r.config, globalConfig: null };
      }
      const r = await api.getStatusline(projectId, harness);
      return { config: r.config, globalConfig: r.globalConfig };
    },
    staleTime: Infinity,
    retry: false,
  });
  const [draft, setDraft] = useState<StatuslineConfig | null>(null);
  const [saveState, setSaveState] = useState<SaveState>('idle');
  const [error, setError] = useState<string | null>(null);
  // 恢复出厂 is destructive (overwrites the global template), so the first
  // click only arms the button; a second click within 5s executes.
  const [resetArmed, setResetArmed] = useState(false);
  // Follow global / Sync from global both discard the local custom config —
  // the first click arms the button, a second click within 5s executes
  // (same two-step pattern as 恢复出厂).
  const [confirmSwitch, setConfirmSwitch] = useState<'follow' | 'sync' | null>(null);
  // A finished drag also fires a click on the capsule — swallow it.
  const lastDragEnd = useRef(0);

  const serverConfig = statusQuery.data?.config ?? null;
  const globalConfig = isGlobal ? serverConfig : (statusQuery.data?.globalConfig ?? null);
  const config = draft ?? serverConfig;

  // 服务端配置刷新（SSE 失效重拉）→ 丢弃本地草稿，展示新真值。
  useEffect(() => {
    setDraft(null);
  }, [statusQuery.data]);

  // statusline 配置被写（本窗口、或别的窗口改了全局模板让跟随的项目重渲染）
  // → 收到服务端 invalidate('statusline') 帧时重拉当前视图。
  useEffect(
    () =>
      registerInvalidator('statusline', () => {
        void queryClient.invalidateQueries({ queryKey: ['statusline'] });
      }),
    [queryClient],
  );

  // Disarm a pending factory reset after a few seconds of hesitation.
  useEffect(() => {
    if (!resetArmed) return;
    const timer = setTimeout(() => setResetArmed(false), 5000);
    return () => clearTimeout(timer);
  }, [resetArmed]);

  // Same hesitation window for the follow/sync confirmations.
  useEffect(() => {
    if (!confirmSwitch) return;
    const timer = setTimeout(() => setConfirmSwitch(null), 5000);
    return () => clearTimeout(timer);
  }, [confirmSwitch]);

  /** First click arms, second click loads the shipped defaults into the form —
   * the normal debounced save then PUTs them and auto-syncs follower projects. */
  const restoreFactory = useCallback(async () => {
    if (!resetArmed) {
      setResetArmed(true);
      return;
    }
    setResetArmed(false);
    setError(null);
    try {
      const factory = await api.getFactoryStatusline();
      setSaveState('idle');
      setDraft(structuredClone(factory));
    } catch (e) {
      setError(String(e));
    }
  }, [resetArmed]);

  const { mutate: persistNow, mutateAsync: persistAsync } = useMutation({
    mutationFn: async (config: StatuslineConfig) => {
      const res = isGlobal
        ? await api.putGlobalStatusline(config, harness)
        : await api.putStatusline(projectId, config, harness);
      if (res.ok) return null;
      return `${res.status} ${await res.text()}`;
    },
    onMutate: () => {
      setSaveState('saving');
      setError(null);
    },
    onSuccess: (failure) => {
      if (failure === null) {
        setSaveState('saved');
      } else {
        setSaveState('error');
        setError(t('statusline.saveFailed', { error: failure }));
      }
    },
    onError: (e) => {
      setSaveState('error');
      setError(String(e));
    },
  });

  const persist = useCallback(async () => {
    if (!draft) return;
    try {
      await persistAsync(draft);
    } catch {
      // onError 已落 saveState/error
    }
  }, [draft, persistAsync]);

  // Auto-save on edit (debounced). Initial server state is not a draft and never saves.
  useEffect(() => {
    if (!draft) return;
    const timer = setTimeout(() => persistNow(draft), 700);
    return () => clearTimeout(timer);
  }, [draft, persistNow]);

  /** Copy the global template into this project as a custom config. */
  function adoptGlobal() {
    if (!globalConfig) return;
    setDraft({ ...globalConfig, source: 'custom' });
  }

  function update(key: SegmentKey, patch: Partial<StatuslineSegment>) {
    setDraft((c) => c && updateSegment(c, key, patch));
  }

  function patch(p: Partial<StatuslineConfig>) {
    setDraft((c) => c && patchConfig(c, p));
  }

  function addRow() {
    setDraft((c) => c && addRowConfig(c));
  }

  function removeRow(line: number) {
    setDraft((c) => c && removeRowConfig(c, line));
  }

  function placeKeyInLine(line: number, key: SegmentKey) {
    setDraft((c) => c && placeKeyInLineConfig(c, line, key));
  }

  function switchKeyInLine(line: number, from: SegmentKey, to: SegmentKey) {
    setDraft((c) => c && switchKeyInLineConfig(c, line, from, to));
  }

  function unplaceFromLine(line: number, key: SegmentKey) {
    setDraft((c) => c && unplaceFromLineConfig(c, line, key));
  }

  function handleDragEnd(e: DragEndEvent) {
    lastDragEnd.current = Date.now();
    const { active, over } = e;
    if (!over) return;
    const key = active.id as SegmentKey;
    const fromLine = (active.data.current?.line as number | undefined) ?? -1;
    const overLine = (over.data.current?.line as number | undefined) ?? -1;
    const overContainer = over.data.current?.container === true;
    setDraft((c) =>
      c
        ? dragSegmentsConfig(c, {
            key,
            fromLine,
            overLine,
            overContainer,
            overId: String(over.id),
          })
        : c,
    );
  }

  return {
    isGlobal,
    config,
    globalConfig,
    statusError: statusQuery.error,
    saveState,
    error,
    resetArmed,
    confirmSwitch,
    setConfirmSwitch,
    restoreFactory,
    persist,
    adoptGlobal,
    update,
    patch,
    addRow,
    removeRow,
    placeKeyInLine,
    switchKeyInLine,
    unplaceFromLine,
    handleDragEnd,
    lastDragEnd,
  };
}
