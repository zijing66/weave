import type { ModelAliasTarget } from '@weavecode/harness';
import type { SessionRow, SessionTerminal } from '@/lib/api';
import { sessionLabel } from '@/lib/hook-payload';
import type { TFunc } from '@/i18n/t';
import type { SessionStatus } from './session-status';

/** 活动序重排落地周期（1 分钟）：事件流实时刷新行数据与成员增删，但既有行的
 *  重排只由这个定时器统一落地——活跃会话多在动时，更短的周期就是一直在滑。 */
export const RESORT_INTERVAL_MS = 60_000;
/** FLIP 位移动画时长：周期重排时卡片从旧位滑到新位。 */
export const FLIP_DURATION_MS = 450;

/** 展示用模型真名（会话卡 / 状态栏共用）：别名有映射取真名，认不出回落转录真名。 */
export function modelDisplayOf(
  row: { model?: string | null; modelAlias?: string | null } | null | undefined,
  targets: readonly ModelAliasTarget[],
): string | null {
  const model = row?.model ?? null;
  const value = row?.modelAlias ?? model ?? '';
  return targets.find((t) => t.alias === value)?.actual ?? model ?? (value || null);
}

/** 剩余存活（ms）：期限 − 现在。now 会落后于刚写入的 lastSeenAt（30s tick、时钟差），
 *  直接相减就把整窗算多一截（90 天显示成 91、1 小时显示成 2 小时）⇒ 封顶到本行自己的窗。 */
export function remainingMsOf(
  row: Pick<SessionRow, 'autoDeleteAt' | 'lastSeenAt'>,
  now: number,
): number {
  if (row.autoDeleteAt == null) return 0;
  return Date.parse(row.autoDeleteAt) - Math.max(now, Date.parse(row.lastSeenAt));
}

/** 会话行的最后更新时刻：跨天要认得出是哪天——当天只给时刻、昨天标「昨天」、更早
 *  补日期（往年带年份）。 */
export function lastSeenLabel(t: TFunc, iso: string, now: number): string {
  const d = new Date(iso);
  const today = new Date(now);
  if (d.toDateString() === today.toDateString()) return d.toLocaleTimeString();
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  if (d.toDateString() === yesterday.toDateString()) return t('tasks.yesterday');
  return d.getFullYear() === today.getFullYear()
    ? `${d.getMonth() + 1}/${d.getDate()}`
    : `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
}

/** 剩余存活倒计时文案：天/时/分三档（ceil）。档位看**取整后**的量（小时不超 23、
 *  分钟不超 59）——阈值卡原始毫秒会让同量在档边换单位说（1 小时跳「60 分钟」）。 */
export function remainingLabel(t: TFunc, remainingMs: number): string {
  const ms = Math.max(0, remainingMs);
  if (ms < 60_000) {
    return t('tasks.autoDeleteSoon');
  }
  const hours = Math.ceil(ms / 3_600_000);
  if (hours >= 24) {
    return t('tasks.autoDeleteInDays', { n: Math.ceil(ms / 86_400_000) });
  }
  const minutes = Math.ceil(ms / 60_000);
  if (minutes >= 60) {
    return t('tasks.autoDeleteInHours', { n: hours });
  }
  return t('tasks.autoDeleteInMinutes', { n: minutes });
}

/**
 * 会话排序口径（活动序）：lastSeenAt（最后一条 hook 事件时刻）倒序、createdAt
 * 决胜——活跃会话上浮、新会话落地即置顶、静默的沉底；对完全静默的列表等价于
 * 创建时间倒序（服务端列表恒 created_at 倒序，活动序是前端层的事）。
 * 给了 `statuses` 时，已关闭类（closed/terminated/gone——会话已不活）整体沉到
 * 活着的后面，层内仍按活动序：旧列表里一条已关闭的高 lastSeenAt 会压住刚打开的。
 */
export function byActivity(a: SessionRow, b: SessionRow, statuses?: ReadonlyMap<string, SessionStatus>): number {
  if (statuses) {
    const closedOf = (id: string): 0 | 1 => {
      const s = statuses.get(id);
      return s === 'closed' || s === 'terminated' || s === 'gone' ? 1 : 0;
    };
    const byClosed = closedOf(a.sessionId) - closedOf(b.sessionId);
    if (byClosed !== 0) return byClosed;
  }
  return (
    Date.parse(b.lastSeenAt) - Date.parse(a.lastSeenAt) ||
    Date.parse(b.createdAt) - Date.parse(a.createdAt)
  );
}

/** 名称过滤：按列表显示名（sessionLabel）大小写不敏感子串匹配；空查询原样返回。 */
export function filterSessionsByName<T extends Pick<SessionRow, 'title' | 'sessionId'>>(
  sessions: readonly T[],
  query: string,
): T[] {
  const q = query.trim().toLowerCase();
  if (!q) return sessions.slice();
  return sessions.filter((s) => sessionLabel(s.title, s.sessionId).toLowerCase().includes(q));
}

/** 一个终端块：块头（终端标识）+ 成员行（块内保持活动序）。 */
export interface TerminalBlock {
  kind: 'block';
  terminal: SessionTerminal;
  rows: SessionRow[];
}

/** 渲染项：终端块 或 未分组的散行。 */
export type SessionListEntry = TerminalBlock | { kind: 'row'; row: SessionRow };

/**
 * 终端分块（窗口管理）：**同一块可见屏幕**上的会话聚成一块，块的位置 = 首成员
 * 在活动序里的位置，块内保持活动序。没有屏幕信息的行（没装 hooks / 终端不支持
 * 反查 / pane 已关）不分组、原位留在块外——不猜它属于哪个终端。块里只有一个
 * 会话也照样立块头：块头答的是「这块屏在哪」，与会话数无关。
 * `poppedSessionIds`（可选）= 已弹出为独立框架页的会话 id：只作用于 `web:` 合成
 * 组——服务端只知道实例活着，不知道浏览器窗口在不在显示；主窗右栏/未弹出的
 * Web 终端会话不算「有屏」，按散行处理。外部终端组不受影响。
 */
export function groupByTerminal(
  rows: readonly SessionRow[],
  poppedSessionIds?: ReadonlySet<string>,
): SessionListEntry[] {
  const out: SessionListEntry[] = [];
  const blocks = new Map<string, TerminalBlock>();
  for (const row of rows) {
    const terminal = row.terminal;
    if (!terminal || (terminal.id.startsWith('web:') && poppedSessionIds && !poppedSessionIds.has(row.sessionId))) {
      out.push({ kind: 'row', row });
      continue;
    }
    let block = blocks.get(terminal.id);
    if (!block) {
      block = { kind: 'block', terminal, rows: [] };
      blocks.set(terminal.id, block);
      out.push(block);
    }
    block.rows.push(row);
  }
  return out;
}

/**
 * 顺序快照合并（成员增删路径）：既有行的相对序**冻结**——会话更新不重排它们；
 * 只做两件即时的事：新行**按活动序插位**、消失行移除。真正的活动序重排交给
 * 周期 tick。`sorted` 提供成员集与新行先后（已按活动序排好）。
 *
 * 新行插到「sorted 里在它前面的最后一枚既有行」之后——真实新会话 lastSeenAt
 * 最新、居 sorted 首位、前面无既有行 ⇒ 照样即时置顶（行为不变）；但「新成员 =
 * 刚创建」对启动条目不成立：它可能派生自一枚跑了几天仍未绑会话的旧实例，无脑
 * 置顶会让它压住一排活跃会话直到下一个重排 tick（2026-12-09 实测）。倒序插入
 * 保证多枚新行之间保持 sorted 先后。
 */
export function mergeNewRows(prev: readonly string[], sorted: readonly string[]): string[] {
  const live = new Set(sorted);
  const kept = prev.filter((id) => live.has(id));
  const known = new Set(kept);
  const fresh = sorted.filter((id) => !known.has(id));
  if (fresh.length === 0) return kept;
  const posOf = new Map(sorted.map((id, i) => [id, i] as const));
  const keptPos = new Map(kept.map((id, i) => [id, i] as const));
  const out = [...kept];
  for (let f = fresh.length - 1; f >= 0; f--) {
    const id = fresh[f]!;
    let after = -1;
    for (let i = (posOf.get(id) ?? 0) - 1; i >= 0; i--) {
      const p = keptPos.get(sorted[i]!);
      if (p !== undefined) {
        after = p;
        break;
      }
    }
    out.splice(after + 1, 0, id);
  }
  return out;
}

/** 逐位相等（顺序快照比较；同一引用直接相等）。 */
export function sameIds(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, i) => id === b[i]);
}

/** 会话级消息信号：会话卡消息徽标与项目卡汇总共用同一判据（一次只亮一档，
 *  优先级 failed > inflight > draft）。failed 档把最新回合报错并入计数，
 *  `turnFailed` = 这一档全是回合报错（没有投递失败）——文案同会话卡。 */
export type MessageSignalKind = 'failed' | 'inflight' | 'draft';

export interface MessageSignal {
  kind: MessageSignalKind;
  n: number;
  turnFailed: boolean;
}

const MESSAGE_SIGNAL_RANK: Record<MessageSignalKind, number> = { failed: 0, inflight: 1, draft: 2 };

export function messageSignalOf(input: {
  failedDeliveries: number;
  lastTurnFailed?: boolean;
  inflight: number;
  draftUnsent: boolean;
}): MessageSignal | null {
  const failed = input.failedDeliveries + (input.lastTurnFailed === true ? 1 : 0);
  if (failed > 0) {
    return {
      kind: 'failed',
      n: failed,
      turnFailed: input.lastTurnFailed === true && input.failedDeliveries === 0,
    };
  }
  if (input.inflight > 0) return { kind: 'inflight', n: input.inflight, turnFailed: false };
  if (input.draftUnsent) return { kind: 'draft', n: 1, turnFailed: false };
  return null;
}

/** 项目卡汇总：高档不顶低档，同档累加计数（draft 恒 1）；turnFailed 取交集
 *  （全是回合报错才用回合报错文案）。 */
export function mergeMessageSignal(prev: MessageSignal | undefined, next: MessageSignal): MessageSignal {
  if (!prev) return next;
  const a = MESSAGE_SIGNAL_RANK[prev.kind];
  const b = MESSAGE_SIGNAL_RANK[next.kind];
  if (a < b) return prev;
  if (a > b) return next;
  if (next.kind === 'draft') return prev;
  return { kind: prev.kind, n: prev.n + next.n, turnFailed: prev.turnFailed && next.turnFailed };
}

export function messageSignalTooltip(t: TFunc, signal: MessageSignal): string {
  if (signal.kind === 'failed') {
    return signal.turnFailed ? t('tasks.turnFailed') : t('tasks.messageFailed', { n: signal.n });
  }
  if (signal.kind === 'inflight') return t('tasks.messageInflight', { n: signal.n });
  return t('tasks.draftUnsent');
}
