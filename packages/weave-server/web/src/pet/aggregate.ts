/** 全局聚合状态机：待答 > 失败 > 运行中 > 刚完成 > 空闲（与任务面板同一判据源）。 */

import type { PetAnimation } from './sprite';
import { deriveSessionStatus } from '@/components/tasks/session-status';
import type { HarnessCatalog } from '@/lib/harness-catalog-core';
import type { HookDispatch } from '@/lib/api';
import type { PendingQuestionEntry, SessionRow } from './data';

/** 跟随状态的常驻气泡（当前只有待答：问题没了才撤）。 */
export interface StateBubble {
  key: string;
  text: string;
  focusSessionId: string | null;
}

export interface Aggregated {
  /** 聚合态 → 动画名。 */
  anim: PetAnimation;
  /** 一次性提醒文案（失败/完成；null = 无）。 */
  bubble: string | null;
  /** 触发气泡的会话（通知 tag 用）。 */
  focusSessionId: string | null;
  /** 要常驻的气泡（待答可多条并列）。 */
  stateBubbles: StateBubble[];
}

export interface AggregateInput {
  sessions: SessionRow[];
  dispatches: HookDispatch[];
  questions: PendingQuestionEntry[];
  pendingRunning: Set<string>;
  harnessCatalog: HarnessCatalog;
  busyAnimation: PetAnimation;
}

/** 会话短标签（与 hook-payload.ts sessionLabel 同法）。 */
function labelOf(s: SessionRow | undefined, sessionId: string): string {
  return s?.title ?? sessionId.slice(0, 8);
}

/** 「刚完成」判据的运行痕迹：上一拍聚合成运行中（结网循环）的时刻。 */
let lastRunningAt = 0;
const JUST_FINISHED_MS = 3 * 60_000;
/** 空闲多久后转睡觉：全部会话静默超过此时长 = 没人盯着，蜷起来值守。 */
const SLEEP_AFTER_MS = 1 * 60_000;

export function noteRunningAt(now: number): void {
  lastRunningAt = now;
}

export function wasRunningRecently(now: number): boolean {
  return lastRunningAt > 0 && now - lastRunningAt < JUST_FINISHED_MS;
}

/**
 * 全局聚合：失败 > 运行中 > 刚完成 > 空闲（待答只进气泡，不抢动画——
 * 提问时宠物该干嘛干嘛，问题挂起不等于活儿停了）。
 * 判据 = 会话列表同一份 deriveSessionStatus（session-status.ts 单点纯函数，
 * pet 与任务面板 import 同一份——不再自带第二份简化判据，两份口径漂移才是
 * 状态忽闪忽闪的根源），只是压成全局一态。
 */
export function aggregate(input: AggregateInput): Aggregated {
  const { sessions, dispatches, questions, pendingRunning, harnessCatalog, busyAnimation } = input;
  const byId = new Map(sessions.map((s) => [s.sessionId, s]));
  const now = Date.now();
  // 运行中的动画是资产属性（pet.json busyAnimation 自声明）：spider 织网检视
  // （review）、仓鼠跑轮（running）——weave 不按 pet id 硬判
  const busyAnim: PetAnimation = busyAnimation;

  const dispatchBySession = new Map<string, HookDispatch[]>();
  for (const d of dispatches) {
    if (!d.sessionId) continue;
    const list = dispatchBySession.get(d.sessionId) ?? [];
    list.push(d);
    dispatchBySession.set(d.sessionId, list);
  }
  const statusOf = (s: SessionRow): string =>
    deriveSessionStatus({
      lastSeenAt: s.lastSeenAt,
      latestEventType: s.lastEventType ?? undefined,
      pidAlive: s.pidAlive ?? undefined,
      hasRunningDispatch: (dispatchBySession.get(s.sessionId) ?? []).some(
        (d) => d.status === 'running',
      ),
      hasRunningShell: s.hasRunningShell === true,
      latestDispatchFailed: (dispatchBySession.get(s.sessionId) ?? [])[0]?.status === 'failed' ||
        (dispatchBySession.get(s.sessionId) ?? [])[0]?.status === 'timeout',
      turnOpen: s.turnOpen,
      interruptedAt: s.interruptedAt ?? undefined,
      compaction: s.harness ? harnessCatalog.get(s.harness)?.compaction : undefined,
      now,
    });
  const failedLatest = new Map<string, string>(); // sessionId → startedAt
  for (const d of dispatches) {
    if (d.sessionId && (d.status === 'failed' || d.status === 'timeout')) {
      const prev = failedLatest.get(d.sessionId);
      if (!prev || d.startedAt > prev) failedLatest.set(d.sessionId, d.startedAt);
    }
  }

  // 待答：每个待答会话各一条常驻气泡，答完才撤；动画不因此切换
  const stateBubbles: StateBubble[] = questions.map((entry) => ({
    key: `q:${entry.sessionId}`,
    text: `⏳ ${labelOf(byId.get(entry.sessionId), entry.sessionId)} 等你回答`,
    focusSessionId: entry.sessionId,
  }));
  // 失败（最新一次失败的派发，30 分钟内才算新闻）
  const failed = [...failedLatest.entries()]
    .filter(([, at]) => now - Date.parse(at) < 30 * 60_000)
    .sort((a, b) => (a[1] < b[1] ? 1 : -1))[0];
  if (failed) {
    return {
      anim: 'failed',
      bubble: `✗ ${labelOf(byId.get(failed[0]), failed[0])} 任务失败`,
      focusSessionId: failed[0],
      stateBubbles,
    };
  }
  // 运行中：与会话列表同一份派生状态（turnOpen 静默窗 / dispatch / pidAlive /
  // 中断 / 压缩全在 deriveSessionStatus 里算好了），pet 不再自带第二份简化判据。
  // 乐观名单并进：dispatch.started 帧已到、API 未确认的会话按运行中算。
  const anyBusy =
    pendingRunning.size > 0 ||
    sessions.some((s) => {
      const st = statusOf(s);
      return st === 'running' || st === 'compacting';
    });
  if (anyBusy) {
    return { anim: busyAnim, bubble: null, focusSessionId: null, stateBubbles };
  }
  // 刚完成：3 分钟内有过运行、现在没了 → 挥腿庆祝一小段（review 已让给运行中的结网循环）
  if (wasRunningRecently(now)) {
    return { anim: 'waving', bubble: '✓ 全部完成', focusSessionId: null, stateBubbles };
  }
  // 空闲：10 分钟内有过任何会话活动 → 安静待机；更久 → 睡觉（值守态，事件即醒）
  const recentActivity = sessions.some((s) => now - Date.parse(s.lastSeenAt) < SLEEP_AFTER_MS);
  return { anim: recentActivity ? 'idle' : 'sleep', bubble: null, focusSessionId: null, stateBubbles };
}
