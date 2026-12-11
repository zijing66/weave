import { useEffect, useState } from 'react';
import { subscribePush } from '@/lib/sse';

/**
 * 项目卡火箭按钮的 launch 角标（launchLive push 帧，5s 值变才推）：
 * live = 项目 → 运行中实例数。agentInstances 帧刻意排除 launch 实例
 * （会冒充会话占位卡），故走这条专用帧。
 */
export function useLaunchLive(): { liveCounts: Record<number, number> } {
  const [liveCounts, setLiveCounts] = useState<Record<number, number>>({});
  useEffect(
    () =>
      subscribePush<{ live: Record<number, number> }>('launchLive', (p) => {
        setLiveCounts(p.live);
      }),
    [],
  );
  return { liveCounts };
}
