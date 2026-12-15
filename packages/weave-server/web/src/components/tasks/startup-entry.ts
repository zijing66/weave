import type { Harness } from '@weavecode/core/harness';
import type { SessionRow } from '@/lib/api';

/** agentInstances 快照帧的一行（mirror of server SnapshotRefresher 的精简载荷）。 */
export interface StartupInstance {
  id: string;
  projectId: number;
  harness: string;
  status: string;
  harnessSessionId: string | null;
  createdAt: string;
  /** 未建档实例充当会话卡时的自动移除时刻（与没发过消息的会话同一档窗，从 `createdAt`
   *  起算——与其余会话行同一口径：期限 = 最后活动时刻 + 窗）；已建档 = null。 */
  autoDeleteAt?: string | null;
  /** 到期由服务端判定并随帧翻转——到期的实例不再出条目。 */
  autoDeleteExpired?: boolean;
}

export interface AgentInstancesSnapshot {
  instances: StartupInstance[];
}

/**
 * 启动实例 → 启动条目（未建档实例在首条消息前的会话卡，形态长在现有列表行上）。
 * 2026-12-08 用户裁决：会话列表只放真实会话——条目是活实例的派生行，不是合成的
 * 占位卡；它没有会话身份，不可改名删除、不进收纳。哪些实例出条目由状态总线按
 * harness 的卡片时机筛（`cardAt = first-turn`），列表与项目行计数读同一份。
 * 派生判据 = 活 headless 实例**未绑**会话（harnessSessionId 空）；同 instanceId
 * 的真行（webInstanceId 精确相等）已在账上则剔除——绑定落定那一拍快照还没换页，
 * 防瞬态双显。保留期与没发过消息的会话同一档：到期即不再出条目（实例本身不动），
 * 卡片上的剩余时间与其余会话读同一个 `autoDeleteAt`。
 * `title` = 条目的显示名：它没有会话身份，列表行、对话标题等各处标签统一用它，
 * 不拿实例 id 片段冒充会话名。
 * `listed` = 出条目的 harness（卡片要等首条消息的那些）；不给 = 全出。
 */
export function startupEntriesOf(
  instances: readonly StartupInstance[],
  sessions: readonly SessionRow[],
  title: string | null = null,
  listed: ReadonlySet<Harness> | null = null,
): SessionRow[] {
  const anchored = new Set(
    sessions.map((s) => s.webInstanceId).filter((v): v is string => !!v),
  );
  const out: SessionRow[] = [];
  for (const inst of instances) {
    if (inst.harnessSessionId || anchored.has(inst.id)) continue;
    if (inst.autoDeleteExpired) continue;
    if (listed && !listed.has(inst.harness as Harness)) continue;
    out.push({
      sessionId: inst.id,
      projectId: inst.projectId,
      title,
      pendingTitle: null,
      createdAt: inst.createdAt,
      lastSeenAt: inst.createdAt,
      autoDeleteAt: inst.autoDeleteAt ?? null,
      harness: inst.harness as Harness,
      pidAlive: true,
      webInstanceId: inst.id,
      canOpenTerminal: true,
      placeholder: true,
    });
  }
  return out;
}
