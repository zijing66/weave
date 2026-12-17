/** 状态变迁 → 动画 + 气泡 + 系统通知。 */

import type { PetAnimation } from './sprite';
import type { Aggregated } from './aggregate';
import { noteRunningAt } from './aggregate';
import { playAnimation } from './stage';
import {
  DONE_TTL_MS,
  FAILED_TTL_MS,
  bubbleKeys,
  dashboardUrlFor,
  notificationsEnabled,
  notifySystem,
  removeBubble,
  upsertBubble,
} from './bubbles';

let lastAnim: PetAnimation | null = null;
/** 本次运行结束后是否已挥过手：3 分钟「刚完成」窗内聚合一拍一变，不锁一次
 * 的话 waving 播完回落 idle 又被拉起重播，看起来在不停打招呼。 */
let wavingDone = false;

export function applyAggregated(next: Aggregated): void {
  // 挥手只庆祝一次：进运行态即复位，完成拍播一遍，窗内后续拍回 idle
  if (next.anim === 'running' || next.anim === 'review') wavingDone = false;
  else if (next.anim === 'waving') {
    if (wavingDone) next = { ...next, anim: 'idle', bubble: null };
    else wavingDone = true;
  }
  if (next.anim === 'review' || next.anim === 'running') noteRunningAt(Date.now());
  // 不另设防抖：判据与列表同一份 deriveSessionStatus——它的 STALE_TURN_MS
  // 静默兜底窗就是防抖（单点内），pet 再加第二层只会引入两边不同步。
  // 运行中（结网/跑轮）无限循环值守；其余动画主循环 ×3 后自然回落 idle。
  // 停止时连切动画一起冻结（画面完全静止），气泡与提醒照常。
  playAnimation(next.anim, next.anim === 'review' || next.anim === 'running' || next.anim === 'sleep');

  // 待答：跟随状态常驻（问题答完即撤）；失败 6s、完成 10s 一次性提醒
  const stateKeys = new Set(next.stateBubbles.map((b) => b.key));
  for (const key of [...bubbleKeys()]) {
    if (!key.startsWith('q:') || stateKeys.has(key)) continue;
    removeBubble(key);
  }
  for (const b of next.stateBubbles) upsertBubble(b.key, b.text, { focusSessionId: b.focusSessionId });

  if (next.anim !== lastAnim && next.bubble) {
    if (next.anim === 'failed') {
      upsertBubble(`f:${next.focusSessionId ?? ''}`, next.bubble, {
        ttlMs: FAILED_TTL_MS,
        focusSessionId: next.focusSessionId,
      });
    } else if (next.anim === 'waving') {
      upsertBubble('done', next.bubble, { ttlMs: DONE_TTL_MS });
    }
    if (next.focusSessionId && notificationsEnabled()) {
      const title = next.anim === 'failed' ? 'Weave 失败' : 'Weave';
      notifySystem(
        title,
        next.bubble.replace(/^[⏳✗]\s*/, ''),
        `weave-pet-${next.focusSessionId}`,
        dashboardUrlFor(next.focusSessionId),
      );
    }
  }
  lastAnim = next.anim;
}
