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
}

export interface AgentInstancesSnapshot {
  instances: StartupInstance[];
}

/**
 * 启动实例 → 仅渲染用的启动条目（2026-12-08 用户裁决：会话列表只放真实会话，
 * 未建档实例不冒充会话卡、不进计数/收纳——只保留「启动反馈 + 发首条消息 +
 * 进终端 + 关闭」的入口，形态长在现有列表行上）。
 * 派生判据 = 活 headless 实例**未绑**会话（harnessSessionId 空）；同 instanceId
 * 的真行（webInstanceId 精确相等）已在账上则剔除——绑定落定那一拍快照还没换页，
 * 防瞬态双显。
 */
export function startupEntriesOf(
  instances: readonly StartupInstance[],
  sessions: readonly SessionRow[],
): SessionRow[] {
  const anchored = new Set(
    sessions.map((s) => s.webInstanceId).filter((v): v is string => !!v),
  );
  const out: SessionRow[] = [];
  for (const inst of instances) {
    if (inst.harnessSessionId || anchored.has(inst.id)) continue;
    out.push({
      sessionId: inst.id,
      projectId: inst.projectId,
      title: null,
      pendingTitle: null,
      createdAt: inst.createdAt,
      lastSeenAt: inst.createdAt,
      harness: inst.harness as Harness,
      pidAlive: true,
      webInstanceId: inst.id,
      canOpenTerminal: true,
      placeholder: true,
    });
  }
  return out;
}
