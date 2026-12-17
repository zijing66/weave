import { readDaemonSettingsSync, DEFAULT_SESSION_IDLE_DAYS } from '../daemon/settings.js';

/** 没等到用户 prompt 的新会话快过期窗（ms）= 1 小时：新建会话要看得见，但无 prompt
 *  的会话不配占 90 天窗口。 */
export const PROMPTLESS_GRACE_MS = 60 * 60_000;

/** 无操作保留窗（ms）= settings `sessions.idleDays`（缺省/坏值回落默认）。 */
export function sessionIdleRetentionMs(): number {
  return (
    (readDaemonSettingsSync().sessions?.idleDays ?? DEFAULT_SESSION_IDLE_DAYS) * 86_400_000
  );
}

/**
 * 自动移除时刻（唯一判据/期限实现）两档：没等到用户 prompt 的会话走 1 小时快过期窗，
 * 收到过 prompt 的走 settings `sessions.idleDays`。期限随行下发，web 渲染剩余存活
 * 倒计时；SessionSweeper 过期即清。
 */
export function autoDeleteAtOf(lastSeenAt: string, promptless: boolean): string {
  return new Date(
    Date.parse(lastSeenAt) + (promptless ? PROMPTLESS_GRACE_MS : sessionIdleRetentionMs()),
  ).toISOString();
}

/** 未建档实例（懒建档宿主首条消息前）充当会话卡时的保留期：与没等到 prompt 的新会话
 *  同一档窗。起点必须是实例建档时刻——卡片上显示的时刻就是它，期限多出一点，倒计时
 *  按小时向上取整就会把 1 小时显示成 2 小时。到期即翻转为已过期——实例快照只在值变时推，
 *  前端不必自己计时。 */
export function unboundRetentionOf(
  inst: { createdAt: string },
  now: number = Date.now(),
): { autoDeleteAt: string; autoDeleteExpired: boolean } {
  const deadline = Date.parse(inst.createdAt) + PROMPTLESS_GRACE_MS;
  return { autoDeleteAt: new Date(deadline).toISOString(), autoDeleteExpired: now >= deadline };
}
