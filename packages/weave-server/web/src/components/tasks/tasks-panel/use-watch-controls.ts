import { useCallback } from 'react';
import { api, type SessionWatchRow, type WatchOn } from '@/lib/api';
import { useT } from '@/i18n/I18nProvider';
import { useToast } from '@/components/Toast';
import { errorText, type ActionFeedback } from '@/lib/action-feedback';
import { ensureNotifyPermission, type NotifyPermission } from '@/lib/browser-notify';
import { ensurePushSubscribed } from '@/lib/push';
import type { MessageKey } from '@/i18n/dict';

/** 权限失败态 → toast 文案键：成因不同口径不同（手机 HTTP 访问是 insecure 不是 denied）。 */
const NOTIFY_TOAST_KEY: Record<Exclude<NotifyPermission, 'granted'>, MessageKey> = {
  denied: 'tasks.notifyDenied',
  unsupported: 'tasks.notifyUnsupported',
  insecure: 'tasks.notifyInsecure',
};

export function useWatchControls({
  fb,
  dashboardWatches,
  refreshWatches,
}: {
  fb: ActionFeedback;
  dashboardWatches: ReadonlyMap<string, SessionWatchRow>;
  refreshWatches: () => void;
}) {
  const t = useT();
  const { show } = useToast();
  const watchStateOf = useCallback((sessionId: string) => fb.stateOf(`watch:${sessionId}`), [fb]);

  const onSubscribeWatch = useCallback(
    (sessionId: string, on: WatchOn[], times: number | null): void => {
      void fb.run(
        `watch:${sessionId}`,
        async () => {
          // 订阅 = 用户手势：此刻申请通知权限（须在手势里，浏览器才弹窗）。
          // 拒绝/不支持/HTTP 访问皆退化为页面内 toast——明确告知成因，不静默降级。
          const permission = await ensureNotifyPermission();
          if (permission !== 'granted') show('info', t(NOTIFY_TOAST_KEY[permission]));
          // 同一手势里尽量把推送也订上（页面关掉后仍可达的通道）；失败静默
          // 降级到「页面开着才提醒」，不打扰订阅本身。
          await ensurePushSubscribed();
          await api.createSessionWatch(sessionId, { on, times });
          refreshWatches();
        },
        { fail: (e) => t('tasks.watchFailed', { error: errorText(e) }) },
      );
    },
    [fb, t, show, refreshWatches],
  );

  const onUnwatch = useCallback(
    (sessionId: string): void => {
      const existing = dashboardWatches.get(sessionId);
      if (!existing) return;
      void fb.run(
        `watch:${sessionId}`,
        async () => {
          await api.deleteSessionWatch(sessionId, existing.id);
          refreshWatches();
        },
        { fail: (e) => t('tasks.unwatchFailed', { error: errorText(e) }) },
      );
    },
    [fb, t, dashboardWatches, refreshWatches],
  );

  return { onSubscribeWatch, onUnwatch, watchStateOf };
}
