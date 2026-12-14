import { useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { subscribeHook } from '@/lib/sse';

/**
 * Runtime Host 状态（资源卡启/停/重启的唯一真源）：连接真值 + 转换态都归
 * 服务端 supervisor，挂载先拉一枪、此后走 `runtime.host` 帧——刷新不丢 loading，
 * 多标签页同源，客户端不再自持状态机。
 */

export type HostPhase = 'idle' | 'starting' | 'stopping' | 'restarting';

export interface HostStatus {
  connected: boolean;
  phase: HostPhase;
}

export function useHostStatus(): HostStatus | null {
  const [status, setStatus] = useState<HostStatus | null>(null);
  useEffect(() => {
    let alive = true;
    void api
      .runtimeHostStatus()
      .then((s) => {
        if (alive) setStatus(s);
      })
      .catch(() => {});
    const off = subscribeHook((frame) => {
      const f = frame as unknown as { connected?: unknown; phase?: unknown };
      if (typeof f.connected !== 'boolean' || typeof f.phase !== 'string') return;
      setStatus({ connected: f.connected, phase: f.phase as HostPhase });
    }, ['runtime.host']);
    return () => {
      alive = false;
      off();
    };
  }, []);
  return status;
}
