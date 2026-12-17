import { useCallback, useEffect, useMemo } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { Harness } from '@weavecode/core/harness';
import {
  api,
  type MessagingCapability,
  type PromptLimits,
  type SessionWatchRow,
  type TerminalPreset,
} from '@/lib/api';
import { registerInvalidator, subscribeHook } from '@/lib/sse';

export function useTasksQueries() {
  const queryClient = useQueryClient();

  // 消息能力矩阵（服务端 MessagingSurface 纯派生）：按钮门控与弹窗模式选项的
  // 唯一真源——web 只渲染不判定，不写死 harness 白名单。完整表不过滤（不支持
  // 的面也在），行内各按钮按字段自取。
  const messagingQuery = useQuery({
    queryKey: ['messaging-capabilities'],
    queryFn: () => api.messagingCapabilities(),
    staleTime: Infinity,
    retry: false,
  });
  const messagingCaps: MessagingCapability[] | null = messagingQuery.data?.capabilities ?? null;
  // prompt 长度策略（core 常量的服务端投影）：输入框预检与「将整块粘贴」提示都用它
  const promptLimits: PromptLimits | null = messagingQuery.data?.promptLimits ?? null;
  const refreshMessagingCaps = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: ['messaging-capabilities'] });
  }, [queryClient]);
  const capabilityMap = useMemo(() => {
    const m = new Map<Harness, MessagingCapability>();
    for (const c of messagingCaps ?? []) m.set(c.harness, c);
    return m;
  }, [messagingCaps]);

  // 空闲订阅面（批 2）：全部 pending，面板只渲染本 dashboard 订的行
  //（watcherSessionId === null）——会话订阅由服务端注入通知，不占铃铛。
  const watchesQuery = useQuery({
    queryKey: ['session-watches'],
    queryFn: () => api.listSessionWatches(),
    staleTime: Infinity,
    retry: false,
  });
  const watches: SessionWatchRow[] | null = watchesQuery.data ?? null;
  const refreshWatches = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: ['session-watches'] });
  }, [queryClient]);
  const dashboardWatches = useMemo(() => {
    const m = new Map<string, SessionWatchRow>();
    for (const w of watches ?? []) {
      if (w.watcherSessionId === null) m.set(w.targetSessionId, w);
    }
    return m;
  }, [watches]);
  const watchOf = useCallback(
    (sessionId: string) => dashboardWatches.get(sessionId),
    [dashboardWatches],
  );
  // watch.fired 帧：订阅落定（fire 即失效）→ 重拉订阅面，铃铛归位。
  useEffect(() => subscribeHook(() => refreshWatches(), ['watch.fired']), [refreshWatches]);

  /** 终端预设（设置页选项，默认 web）：`web` = 会话起在 Runtime Host、右栏同区
   *  在对话与终端之间切换；其他 preset 仍是外部终端窗口（null = 还没取到）。 */
  const settingsQuery = useQuery({
    queryKey: ['daemon-settings'],
    queryFn: () => api.getDaemonSettings(),
    staleTime: Infinity,
    retry: false,
  });
  const terminalPreset: TerminalPreset | null =
    settingsQuery.data?.settings.terminal.preset ?? null;
  // prompt 列合成终端通道（随 settings 变）——设置保存推 invalidate('settings')
  // 帧，接到重拉上，按钮门控不卡旧值。
  useEffect(
    () =>
      registerInvalidator('settings', () => {
        refreshMessagingCaps();
        void queryClient.invalidateQueries({ queryKey: ['daemon-settings'] });
      }),
    [queryClient, refreshMessagingCaps],
  );
  const webMode = terminalPreset === 'web';

  return {
    messagingCaps,
    promptLimits,
    capabilityMap,
    dashboardWatches,
    watchOf,
    refreshWatches,
    webMode,
  };
}
