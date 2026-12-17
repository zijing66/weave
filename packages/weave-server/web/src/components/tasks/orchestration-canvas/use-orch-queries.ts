import { useCallback, useEffect, useMemo, type Dispatch, type SetStateAction } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { Harness } from '@weavecode/core/harness';
import {
  api,
  type MessagingCapability,
  type NotifyChannelRow,
  type OrchestrationRow,
  type PromptLimits,
} from '@/lib/api';
import { registerInvalidator } from '@/lib/sse';

/** 消息能力矩阵（服务端 MessagingSurface 纯派生）：可编排的会话 = 有 prompt
 *  通道的那些（引擎只用 prompt 通道），web 不写死 harness 白名单。 */
export function useOrchCapabilities(): {
  messagingCaps: MessagingCapability[] | null;
  promptLimits: PromptLimits | null;
  capabilityMap: Map<Harness, MessagingCapability>;
} {
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: ['messaging-capabilities'],
    queryFn: () => api.messagingCapabilities(),
    staleTime: Infinity,
    retry: false,
  });
  const refresh = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: ['messaging-capabilities'] });
  }, [queryClient]);
  useEffect(() => registerInvalidator('settings', refresh), [refresh]);
  const messagingCaps = query.data?.capabilities ?? null;
  const promptLimits = query.data?.promptLimits ?? null;
  const capabilityMap = useMemo(() => {
    const m = new Map<Harness, MessagingCapability>();
    for (const c of messagingCaps ?? []) m.set(c.harness, c);
    return m;
  }, [messagingCaps]);
  return { messagingCaps, promptLimits, capabilityMap };
}

/** 编排列表（全局共享；项目视图按起始会话所属项目过滤）。 */
export function useOrchList(projectId: number | null): {
  list: OrchestrationRow[] | null;
  setList: Dispatch<SetStateAction<OrchestrationRow[] | null>>;
  refreshList: () => Promise<void>;
} {
  const queryClient = useQueryClient();
  const queryKey = useMemo(() => ['orchestrations', projectId ?? 'all'] as const, [projectId]);
  const query = useQuery({
    queryKey,
    queryFn: () => api.listOrchestrations(projectId ?? undefined),
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });
  const refreshList = useCallback(async (): Promise<void> => {
    await queryClient.invalidateQueries({ queryKey });
  }, [queryClient, queryKey]);
  const setList = useCallback<Dispatch<SetStateAction<OrchestrationRow[] | null>>>(
    (action) => {
      queryClient.setQueryData<OrchestrationRow[] | undefined>(queryKey, (prev) => {
        const current = prev ?? null;
        const next = typeof action === 'function' ? action(current) : action;
        return next ?? undefined;
      });
    },
    [queryClient, queryKey],
  );
  return { list: query.data ?? null, setList, refreshList };
}

/** 判定引擎信号（边面板提示用）：决策模型配没配（settings 派生，一次拉取）。 */
export function useOrchDecisionConfigured(): boolean | null {
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: ['daemon-settings'],
    queryFn: () => api.getDaemonSettings(),
    staleTime: Infinity,
    retry: false,
  });
  useEffect(
    () =>
      registerInvalidator('settings', () => {
        void queryClient.invalidateQueries({ queryKey: ['daemon-settings'] });
      }),
    [queryClient],
  );
  if (!query.data) return null;
  const decision = query.data.settings.decision;
  return !!decision?.apiKeySet || !!(decision?.baseUrl && decision?.model);
}

/** 外发提醒通道（webhook 出口可选用）；打开编辑面时拉一次。 */
export function useOrchNotifyChannels(enabled: boolean): NotifyChannelRow[] | null {
  const query = useQuery({
    queryKey: ['notify-channels'],
    queryFn: () => api.listNotifyChannels(),
    enabled,
    staleTime: 0,
    retry: false,
  });
  return query.data?.channels ?? (query.isError ? [] : null);
}
