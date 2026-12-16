import type { Harness } from '@weavecode/core';

/**
 * 跨 harness 的存活图与三态合成（`pidAliveOf`）。
 *
 * 存活图只输出判得动的条目；「查无登记」的兜底判死按 harness 分账——只有
 * 「活着必有登记、进程退登记即消失」的 harness 才可查无判死，且带豁免窗防
 * 启动竞态；其余 harness 查无 = 未知。图带 `readable` 位：这一拍读挂/探针
 * 失败时整拍不判，绝不集体误判死。
 */

/** claude 注册表新会话启动竞态豁免：lastSeen 在此窗口内且查无登记 → 当未知，不判死。 */
export const CLAUDE_REG_GRACE_MS = 90_000;

/** codex thread 锁失去 HELD / 查无锁的豁免窗：期内当未知，过窗才判死。 */
export const CODEX_LOCK_GRACE_MS = 90_000;

/**
 * 查无登记可判死的 harness → 豁免窗（null = 不判，查无即未知）：
 * - claude：注册表随进程死被清（正常退出自清/崩溃后由后续启动 GC）；
 * - codex：thread 锁正常关闭即删、崩溃后残留可独占打开（判 FREE），查无锁 =
 *   会话已关闭——Codex Desktop / TUI 关闭不发 SessionEnd，这是唯一的终态路径；
 * - antigravity：presence 锁退出后残留，查无锁不说明已死。
 */
const ABSENT_GRACE_MS: Record<Harness, number | null> = {
  claude: CLAUDE_REG_GRACE_MS,
  codex: CODEX_LOCK_GRACE_MS,
  antigravity: null,
};

/** 带可读位的存活图：`readable:false` = 这一拍读挂/探针失败（非「真查无」）——
 *  消费方 `pidAliveOf` 据此把兜底判死整拍降级为未知。普通 Map 的子类，存量
 *  消费方（按 Map 用）不受影响。 */
export class LivenessMap extends Map<string, boolean> {
  constructor(
    entries?: readonly [string, boolean][],
    /** 整图这一拍是否读成功；缺省 true（图本身可靠）。 */
    readonly readable: boolean = true,
    /** 读挂/探针失败的 harness 集（只降级这些 harness 的兜底；readable=false 时全降级）。 */
    readonly unreadableHarnesses: ReadonlySet<string> = new Set(),
  ) {
    super(entries);
  }
}

/**
 * 单条会话的 pidAlive 三态：
 * - 登记命中 → 直接是存活图的结果（true/false）；
 * - 查无登记 + harness 在 `ABSENT_GRACE_MS` 表内 + lastSeen 已过豁免窗 → false
 *   （claude 注册表 / codex thread 锁：活着必有登记，查无即进程已死）；
 * - 豁免窗内不猜（新会话/刚拉起，登记可能还没落盘）；
 * - **这一拍读挂/探针失败**（`readable:false` 或该 harness 在 `unreadableHarnesses`）
 *   → 恒 null：兜底的前提是「确实读到了且无此登记」；
 * - 「仅一条 SessionStart」的空壳行不判：/continue、compact 会各留一行幽灵会话
 *   （事件跟在新 id 后面流），判死会把活着的会谈错标 terminated；它们交给
 *   SessionSweeper 清（宿主丢弃的见 shellDiscardedByHost，其余保活期后）；
 * - 其余（antigravity/未知 harness/新鲜会话）→ null，上游不判。
 */
export function pidAliveOf(
  row: {
    sessionId: string;
    harness?: string | null;
    lastSeenAt: string;
    lastEventType?: string | null;
    eventCount?: number;
  },
  liveness: Map<string, boolean> & { readable?: boolean; unreadableHarnesses?: ReadonlySet<string> },
  now: number = Date.now(),
): boolean | null {
  const registered = liveness.get(row.sessionId);
  if (registered !== undefined) return registered;
  if (liveness.readable === false) return null;
  if (row.harness != null && liveness.unreadableHarnesses?.has(row.harness)) return null;
  const grace = row.harness != null ? (ABSENT_GRACE_MS[row.harness as Harness] ?? null) : null;
  if (grace == null) return null;
  if (row.lastEventType === 'SessionStart' && (row.eventCount ?? 0) <= 1) return null;
  const seen = Date.parse(row.lastSeenAt);
  if (!Number.isFinite(seen) || now - seen < grace) return null;
  return false;
}
