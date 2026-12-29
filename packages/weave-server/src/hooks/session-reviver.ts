import { join } from 'node:path';
import { dataRoots } from '../db/paths.js';
import { readJsonLedger, writeJsonLedger } from '../db/json-ledger.js';
import { pidAliveOf } from '@weavecode/harness';
import { readDaemonSettingsSync, DEFAULT_AUTO_REVIVE_SETTINGS } from '../daemon/settings.js';
import type { EnsureOpenResult } from '../daemon/session-open.js';
import type { SessionRow } from '../repositories/session-rows.js';

/**
 * 会话自动拉起（daemon 重启后）：非正常结束（回合开着 + 进程已死）或带定时任务
 * 的会话，自动 resume 回 Runtime Host——拉起即止（不重发被打断的回合，重发有
 * 半截工具调用的重复执行风险）。外部终端形态的会话不拉（`agent_instances` 里无
 * 绑定行 = 外部形态）；liveness 宽限窗内不判死；主动中断（转录有中断标记）不拉
 * ——用户自己停的，自动拉起违背意图。
 *
 * 判据全查既有账：回合开合 = `listWithCounts` 的 `turnOpen`（HARNESS_LIFECYCLE
 * 派生，三 harness 通用）；进程死 = `pidAliveOf` 三态；cron = activity 槽
 * `cronsOf` 快照（最后一条 Stop/SubagentStop 报的声明性全集，死会话不会再有新
 * 快照，最后一份就是它生前的账）；headless 形态 = `agentInstances.unsettledBySession`
 * （web 起的会话建档即绑；只认最近一行——对账成 failed 的行也算，exited 不算）。
 */

/** 会话拉起冷却：resume 起手宿主补 SessionStart 会把 turnOpen 重置、
 *  agy 甚至连 SessionStart 都要等首条 prompt——不冷却就是无限重拉。 */
const REVIVE_COOLDOWN_MS = 10 * 60_000;

/** 回合收尾静默窗：崩溃收尾链（StopFailure 落库 / 子代理收尾）可能还在跑，
 *  刚死的那一拍不拉（宁可晚一轮 tick）。与前端 STALE_TURN_MS 同口径 5 分钟。 */
const QUIET_MS = 5 * 60_000;

/** 账面文件（cache 域——可弃，丢了退全量拉起判定，幂等不致错）。
 *  测试注入重定向（同 setDaemonSettingsDb 先例），不碰活数据目录。 */
let ledgerDirOverride: string | null = null;

/** 测试注入：账面目录重定向（传 null 还原）。 */
export function setReviveLedgerDirForTest(dir: string | null): void {
  ledgerDirOverride = dir;
}

function ledgerPath(): string {
  return join(ledgerDirOverride ?? dataRoots().cache, 'session-revive-ledger.json');
}

interface ReviveLedger {
  /** sessionId → 上次拉起时刻（ms）。 */
  revivedAt: Record<string, number>;
}

function readLedger(): ReviveLedger {
  return readJsonLedger<ReviveLedger>(ledgerPath()) ?? { revivedAt: {} };
}

/**
 * 单会话的拉起判定（纯函数，测试直接喂行）：
 * - `revivedAt` 冷却命中 → null（刚拉过）
 * - 进程活着 / 判不了（三态 null）→ null
 * - 回合开着 + 超静默窗 → 'abnormalEnd'（主动中断且 reasons 不含 'aborted' → null）
 * - 有活跃 cron → 'crons'（回合关着也算：cron 会话要按点续命）
 * - 都不命中 / 理由被白名单排除 → null
 */
export function reviveReasonOf(
  row: {
    sessionId: string;
    turnOpen?: boolean;
    lastSeenAt: string;
  },
  input: {
    now: number;
    quietMs?: number;
    cooldownMs?: number;
    revivedAt?: number | null;
    pidAlive: boolean | null;
    /** 该会话的活跃 cron 行数（activity 槽 cronsOf 的 length）。 */
    cronCount: number;
    /** 转录最后一条中断标记晚于最后主回合事件 → 用户主动中断。 */
    interrupted: boolean;
    /** 理由白名单（settings.sessions.autoRevive.reasons）。 */
    reasons: ReadonlyArray<'abnormalEnd' | 'crons' | 'aborted'>;
  },
): 'abnormalEnd' | 'crons' | 'aborted' | null {
  const quietMs = input.quietMs ?? QUIET_MS;
  const cooldownMs = input.cooldownMs ?? REVIVE_COOLDOWN_MS;
  if (input.revivedAt != null && input.now - input.revivedAt < cooldownMs) return null;
  if (input.pidAlive !== false) return null;
  const seen = Date.parse(row.lastSeenAt);
  if (!Number.isFinite(seen) || input.now - seen < quietMs) return null;
  if (row.turnOpen === true) {
    if (input.interrupted) {
      return input.reasons.includes('aborted') ? 'aborted' : null;
    }
    return input.reasons.includes('abnormalEnd') ? 'abnormalEnd' : null;
  }
  if (input.cronCount > 0 && input.reasons.includes('crons')) return 'crons';
  return null;
}

/**
 * 两个 daemon 入口（生产 start.ts / dev dev-entry.ts）共用的装配点——入口漂移
 * 防线（SessionSweeper 同款）。启动 60s 后首轮（codex 锁探针 90s 宽限窗 + 探针
 * 缓存要时间预热，立刻跑会把「没探到」读成「死了」），之后与 SessionSweeper
 * 同周期 5 分钟一拍；unref 不吊住 daemon 退出。
 */
export function startSessionReviver(deps: {
  sessions: { listWithCounts(): Array<{ sessionId: string; turnOpen?: boolean; lastSeenAt: string }> };
  /** activity 槽 cron 账（快照语义见 activity-tracker）。 */
  cronsOf(sessionId: string): unknown[];
  /** 中断标记探测（session-probe）：晚于基准才非 null。 */
  interruptedAt(sessionId: string, lastMainEventAt: string): number | null;
  lastMainEventAtOf(sessionId: string): string | null;
  /** worker 读池的异步会话行 / 批量主回合时刻来源（缺席走同步单行）。 */
  listSessionsAsync?: () => Promise<Array<Pick<SessionRow, 'sessionId' | 'turnOpen' | 'lastSeenAt'>>>;
  lastMainEventAtManyAsync?: (sessionIds: readonly string[]) => Promise<Record<string, string>>;
  /** headless 实例绑定面（sessionId → projectId）：命中才有资格拉起。 */
  headlessBound(sessionId: string): boolean;
  /** 拉起执行（createEnsureOpen 工厂）：单飞 + 等 SessionStart。 */
  ensureOpen(sessionId: string): Promise<EnsureOpenResult>;
  /** 拉起开始广播（前端终端按钮转 loading）；缺省静默。 */
  onOpening?: (sessionId: string) => void;
  /** 存活图（合并图，三态语义由 pidAliveOf 合成）。 */
  livenessOf(): Map<string, boolean>;
  /** 周期与首轮延迟注入（测试用）；缺省 60s 首轮 / 5min 周期。 */
  firstDelayMs?: number;
  intervalMs?: number;
}): NodeJS.Timeout {
  const firstDelay = deps.firstDelayMs ?? 60_000;
  const interval = deps.intervalMs ?? 5 * 60_000;
  const reviver = new SessionReviver(deps);
  const timer = setTimeout(() => {
    void reviver.sweep();
    const loop = setInterval(() => void reviver.sweep(), interval);
    loop.unref();
  }, firstDelay);
  timer.unref();
  return timer;
}

export class SessionReviver {
  constructor(private readonly deps: Parameters<typeof startSessionReviver>[0]) {}

  /** 扫一轮，返回拉起的会话数（幂等，可反复调用）。 */
  sweep(): number | Promise<number> {
    if (this.deps.listSessionsAsync) {
      return this.deps.listSessionsAsync().then(async (rows) => {
        const lastMain = this.deps.lastMainEventAtManyAsync
          ? await this.deps.lastMainEventAtManyAsync(rows.map((row) => row.sessionId))
          : null;
        return this.sweepRows(rows, lastMain);
      });
    }
    return this.sweepRows(this.deps.sessions.listWithCounts(), null);
  }

  private sweepRows(
    rows: Array<Pick<SessionRow, 'sessionId' | 'turnOpen' | 'lastSeenAt'>>,
    lastMainById: Record<string, string> | null,
  ): number {
    let revived = 0;
    try {
      const now = Date.now();
      const liveness = this.deps.livenessOf();
      const ledger = readLedger();
      const settings = readDaemonSettingsSync().sessions?.autoRevive ?? DEFAULT_AUTO_REVIVE_SETTINGS;
      if (!settings.enabled) return 0;
      const reasons = settings.reasons;
      for (const row of rows) {
        if (!this.deps.headlessBound(row.sessionId)) continue;
        const reason = reviveReasonOf(row, {
          now,
          revivedAt: ledger.revivedAt[row.sessionId] ?? null,
          pidAlive: pidAliveOf(row, liveness, now),
          cronCount: this.deps.cronsOf(row.sessionId).length,
          interrupted:
            this.deps.interruptedAt(
              row.sessionId,
              (lastMainById?.[row.sessionId] ?? this.deps.lastMainEventAtOf(row.sessionId)) ??
                row.lastSeenAt,
            ) !== null,
          reasons,
        });
        if (reason === null) continue;
        ledger.revivedAt[row.sessionId] = now;
        writeJsonLedger(ledgerPath(), ledger);
        revived++;
        this.deps.onOpening?.(row.sessionId);
        // 逐个 await 慢操作不吊扫描：错误只记冷却（失败也冷却，防失败风暴）。
        void this.deps.ensureOpen(row.sessionId).catch(() => {});
      }
    } catch {
      // 扫描失败静默：下一拍重试
    }
    return revived;
  }
}
