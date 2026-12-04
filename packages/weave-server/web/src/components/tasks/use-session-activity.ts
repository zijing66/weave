import { useCallback, useEffect, useRef, useState } from 'react';
import { api, type SessionActivity } from '@/lib/api';
import { registerInvalidator, subscribeHook, type HookFrame } from '@/lib/sse';

/** 数据相位：loading = 首拉未归；ready = 有快照（可能全空）；unsupported = 该 harness 无 activity 槽。 */
export type ActivityPhase = 'loading' | 'ready' | 'unsupported';

/**
 * 会话活动数据的单点拉取（按钮徽标与右栏面板共用，防双订阅双请求）：
 * fetch + 1.5s 节流 + invalidator + hook 帧订阅。子 agent 的工具事件很密，
 * 节流够覆盖「出生帧到了、转录文件还没建」的那一拍。
 */
export function useSessionActivity(sessionId: string): {
  activity: SessionActivity | null;
  phase: ActivityPhase;
  reload: () => void;
} {
  const [activity, setActivity] = useState<SessionActivity | null>(null);
  const [phase, setPhase] = useState<ActivityPhase>('loading');

  const lastLoadRef = useRef(0);
  const tailTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingTailRef = useRef(false);
  const load = useCallback(() => {
    lastLoadRef.current = Date.now();
    api
      .sessionActivity(sessionId)
      .then((r) => {
        // supported=false（无槽 harness）与请求失败分开：面板对前者给「不支持」说明、对后者可重试。
        if (r.supported) {
          setActivity(r);
          setPhase('ready');
        } else {
          setActivity(null);
          setPhase('unsupported');
        }
      })
      .catch(() => {
        // 已有快照就保留旧账（面板不闪空），只在首拉未归时维持 loading。
        setActivity((prev) => prev ?? null);
      });
  }, [sessionId]);
  // leading + trailing 节流：孤立事件（一条消息、一次 spawn）零延迟即时拉；
  // 密集事件（子 agent 工具流）限频 1.5s，限频窗口内落下的尾部事件补一拉——
  // 只「到点才发」的话，最后一拍之后的状态变化要再等下一帧才可见。
  const loadSoon = useCallback(() => {
    if (Date.now() - lastLoadRef.current < 1500) {
      if (pendingTailRef.current) return;
      pendingTailRef.current = true;
      tailTimerRef.current = setTimeout(() => {
        pendingTailRef.current = false;
        load();
      }, 1500 - (Date.now() - lastLoadRef.current));
      return;
    }
    load();
  }, [load]);

  useEffect(load, [load]);
  useEffect(() => registerInvalidator('sessionActivity', load), [load]);
  useEffect(
    () => () => {
      if (tailTimerRef.current) clearTimeout(tailTimerRef.current);
    },
    [],
  );

  // 子 agent 的任何帧（SubagentStart 与它自己的工具事件都带 agentId）——只认收尾帧
  // 的话，运行中的子 agent 要等它停了才会出现在面板上。后台 shell / 消息出生、
  // 收到向跨会话消息、任务清单落盘同理。
  useEffect(
    () =>
      subscribeHook(
        (f: HookFrame) => {
          if (f.sessionId !== sessionId) return;
          if (
            f.agentId ||
            f.spawnAgentId ||
            f.bgShell ||
            f.backgroundTasks ||
            f.sentMessage ||
            f.crossSessionMessage ||
            f.taskTools
          )
            loadSoon();
        },
        ['event.ingested'],
      ),
    [sessionId, loadSoon],
  );

  return { activity, phase, reload: load };
}
