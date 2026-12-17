import { useEffect, useState, useSyncExternalStore } from 'react';
import { bootRequests } from '@/lib/boot-requests';
import { sseConnected, subscribeSseConnection } from '@/lib/sse';
import { useAuthState } from '@/lib/auth';
import { useSessionStatus } from '@/components/tasks/session-status-store';

/** 启动页各路信号的兜底窗：某一路挂住也不能把启动页焊在屏上。 */
const BOOT_STAGE_FALLBACK_MS = 8_000;
/** 进度分母 = HTTP 计数器总额 + 实时通道一路（SSE 是流，单独当一格）。 */
const BOOT_LIVE_WEIGHT = 1;

/**
 * 启动进度 = bootRequests 计数器（每个真实 HTTP 请求发出即计、响应即清一格）
 * + 实时通道一路。兜底 8s：超时即封账（启动页不许焊死），阶段文案取第一个
 * 未就位组的功能描述。用 useSyncExternalStore 订阅计数器（请求一发出分母就动）。
 */
export function useBootProgress(): { progress: number; done: number; total: number; stage: 'link' | 'projects' | 'sessions' | 'live' } {
  const auth = useAuthState();
  const [live, setLive] = useState(sseConnected());
  useEffect(() => subscribeSseConnection(() => setLive(sseConnected())), []);
  const { sessions, projectStats } = useSessionStatus();
  const req = useSyncExternalStore(bootRequests.subscribe, bootRequests.snapshot);
  const [fallback, setFallback] = useState(false);
  // 核心数据就位（projects 回来 → shellReady）即封账：此后 Dashboard 挂载发的
  // 尾部请求不进账——分母存的是「首屏真实请求数」，尾部请求涨分母会让存量
  // 只涨不落（2026-11-09 用户实测 65 → 60 后分母仍是 65）。8s 兜底同理。
  useEffect(() => {
    if (auth !== 'authenticated') return;
    const timer = setTimeout(() => {
      setFallback(true);
      bootRequests.seal();
    }, BOOT_STAGE_FALLBACK_MS);
    return () => clearTimeout(timer);
  }, [auth]);
  useEffect(() => {
    if (sessions !== null) bootRequests.seal();
  }, [sessions]);
  const total = req.total + BOOT_LIVE_WEIGHT;
  const done = req.done + (live || fallback ? 1 : 0);
  // 就位判据与「数据门」解耦：核心数据（shellReady 会调 onBootReady）+ 实时通道
  // 就位即算满——分母固化自上次启动，本次请求若比上次少，进度条到不了 1 是
  // 正常的（少的那格本就没发），不能反过来卡住进 dashboard。
  const stage = auth === 'unknown'
    ? 'link'
    : !fallback && sessions === null
      ? 'sessions'
      : (projectStats.size === 0 && !fallback)
        ? 'projects'
        : 'live';
  // min(1, …)：分母是上次固化值，本次请求数可少可多，进度夹在 [0,1]
  return { progress: Math.min(1, total === 0 ? 0 : done / total), done, total, stage };
}
