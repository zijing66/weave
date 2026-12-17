import { useCallback } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useToast } from '@/components/Toast';
import { useT } from '@/i18n/I18nProvider';
import {
  ensurePushSubscribed,
  pushChannelState,
  unsubscribePush,
  type PushChannelState,
} from '@/lib/push';
import { ensureNotifyPermission } from '@/lib/browser-notify';
import { PUSH_PERMISSION_KEY } from './settings-model';

/** 本浏览器推送通道态（逐设备开关，不属于 daemon settings——不进保存流程）。 */
export function usePushToggle({ open }: { open: boolean }) {
  const t = useT();
  const { show } = useToast();
  const queryClient = useQueryClient();
  const pushQuery = useQuery({
    queryKey: ['push-channel-state'],
    queryFn: () => pushChannelState(),
    enabled: open,
    staleTime: 0,
    retry: false,
  });
  const pushState: PushChannelState | null = pushQuery.data ?? null;

  /** 推送开关：开向 = 权限申请 + 订阅（手势内）；失败可见（不静默回弹）。 */
  const onTogglePush = useCallback(
    (on: boolean): void => {
      void (async () => {
        const refresh = () => queryClient.invalidateQueries({ queryKey: ['push-channel-state'] });
        if (on) {
          const permission = await ensureNotifyPermission();
          if (permission !== 'granted') {
            show('info', t(PUSH_PERMISSION_KEY[permission]));
            await refresh();
            return;
          }
          const result = await ensurePushSubscribed({ force: true });
          if (result !== 'ok') {
            show('info', t('settings.pushFailed'));
            await refresh();
            return;
          }
        } else {
          await unsubscribePush();
        }
        await refresh();
      })();
    },
    [t, show, queryClient],
  );

  return { pushState, onTogglePush };
}
