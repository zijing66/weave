import type { Harness } from '@weavecode/core';

export interface SessionRow {
  sessionId: string;
  projectId: number | null;
  /** 所属项目名/路径（GET /sessions 按 projectId 现算附加；仓储查询不填）。 */
  projectName?: string | null;
  projectPath?: string | null;
  /** 所属项目是超级代理仓（listWithCounts 查询填充）——不自动回收、不收纳、不被内存压力淘汰。 */
  projectSuperagent?: boolean;
  /** 已生效的自定义标题（hook sessionTitle / dashboard 改名落地后）。 */
  title: string | null;
  /** dashboard 改名待生效：下次 SessionStart(resume)/UserPromptSubmit 时经 hook 下发。 */
  pendingTitle: string | null;
  lastSeenAt: string;
  createdAt: string;
  /** 该会话的 hook 事件数（listWithCounts 查询填充；其他查询为 undefined）。 */
  eventCount?: number;
  /** 会话归属 harness = 最新一条 hook 事件的 source（listWithCounts 查询填充）。 */
  harness?: Harness | null;
  /** 外发通知通道选择：NULL = 继承项目，[] = 不发外发通道，[id…] = 只发这些。 */
  notifyChannelIds: string[] | null;
  /** 应用通道目标群覆盖（channelId→群 id）：缺键 = 继承项目。 */
  notifyTargets: Record<string, string> | null;
  /** 回合开合的服务端基线：最后一条 UserPromptSubmit 晚于最后一条回合收尾事件
   *  （Stop/StopFailure/SessionEnd，以及非压缩的 SessionStart——终端挂掉后 resume
   *  起来不会有 Stop；listWithCounts 查询填充）——前端帧态丢失/重挂载时的权威兜底。 */
  turnOpen?: boolean;
  /** 最新一条 hook 事件类型（listWithCounts 查询填充）——web 状态总线判「关闭」
   *  （SessionEnd）不必再为每个会话拉事件。 */
  lastEventType?: string | null;
  /** 最新回合以失败收尾且其后无实质活动（listWithCounts 派生）——web 状态机
   *  判 failed（卡片/项目卡红框提示）。哑事件（Notification）不顶掉它。 */
  lastTurnFailed?: boolean;
  /** 这个会话真跑过（有过 UserPromptSubmit 或收尾事件；listWithCounts 查询填充）。
   *  「有没有转录」的判据要用它：没跑过的会话本来就还没写过转录，没内容不是丢失。 */
  hasRun?: boolean;
  /** 自动移除时刻（= lastSeenAt + 该档保留窗；listWithCounts 派生，两档——没等到
   *  用户 prompt 的新会话快过期，收到过 prompt 的走设置页「无操作会话 n 天后自动
   *  移除」那条线；会话行剩余存活倒计时即读它）。 */
  autoDeleteAt?: string | null;
  /** 还没等到用户 prompt（listWithCounts 派生）——编排的会话选择器按它排除短
   *  有效期会话，与 autoDeleteAt 的档位同一判据。 */
  promptless?: boolean;
  /** 最新一条助手侧对话消息（闭轮/压缩收尾）的事件 id：会话卡「有更新」标识拿它
   *  跟服务端已读位置比对。用户开轮气泡自带投递状态（排队中/发送中/已发出），不计入。 */
  lastMessageEventId?: number | null;
  /** 上次打开该会话时看到的最新对话消息事件 id（跨终端共享的已读位置；
   *  NULL = 从未在任何终端打开过 → 不提醒）。 */
  lastReadEventId?: number | null;
}

export function toSession(row: Record<string, unknown>): SessionRow {
  let notifyChannelIds: string[] | null = null;
  if (row.notify_channel_ids != null) {
    try {
      const parsed: unknown = JSON.parse(String(row.notify_channel_ids));
      if (Array.isArray(parsed) && parsed.every((v) => typeof v === 'string')) {
        notifyChannelIds = parsed as string[];
      }
    } catch {
      // 坏 JSON 当 NULL（继承项目）
    }
  }
  return {
    sessionId: String(row.session_id),
    projectId: row.project_id == null ? null : Number(row.project_id),
    title: row.title == null ? null : String(row.title),
    pendingTitle: row.pending_title == null ? null : String(row.pending_title),
    lastSeenAt: String(row.last_seen_at),
    createdAt: String(row.created_at),
    notifyChannelIds,
    notifyTargets: parseTargets(row.notify_targets),
    lastReadEventId:
      row.last_read_event_id == null ? null : Number(row.last_read_event_id),
    ...(row.project_superagent != null
      ? { projectSuperagent: Number(row.project_superagent) === 1 }
      : {}),
  };
}

/** 目标群表：坏 JSON / 非字符串值当 NULL（发送时按缺目标报错）。 */
function parseTargets(raw: unknown): Record<string, string> | null {
  if (raw == null) return null;
  try {
    const parsed: unknown = JSON.parse(String(raw));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    const entries = Object.entries(parsed as Record<string, unknown>).filter(
      (e): e is [string, string] => typeof e[1] === 'string',
    );
    return entries.length > 0 ? Object.fromEntries(entries) : null;
  } catch {
    return null;
  }
}
