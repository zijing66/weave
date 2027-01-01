import { join } from 'node:path';
import { dataRoots } from '../db/paths.js';
import { readJsonLedger, writeJsonLedger } from '../db/json-ledger.js';
import { pidAliveOf } from '@weavecode/harness';
import { readDaemonSettingsSync, DEFAULT_AUTO_REVIVE_SETTINGS } from '../daemon/settings.js';
import type { EnsureOpenResult } from '../daemon/session-open.js';
import type { HeadlessBinding } from '../repositories/agent-instances.js';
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
 * `cronsOf` 快照 + harness activity 面的 durable 文件面兜底；headless 形态 =
 * `agentInstances.headlessBindingOf`（web 起的会话建档即绑；exited 只对普通会话
 * 视为用户关闭，cron 会话仍救）。带活跃 cron 的会话见「crons」分支：不等 5 分钟
 * 收尾静默窗、不因实例 exited 放弃，短周期任务（每分钟）也要在下次触发前续上。
 */

/** 会话拉起冷却：resume 起手宿主补 SessionStart 会把 turnOpen 重置、
 *  agy 甚至连 SessionStart 都要等首条 prompt——不冷却就是无限重拉。 */
const REVIVE_COOLDOWN_MS = 10 * 60_000;

/** 回合收尾静默窗：崩溃收尾链（StopFailure 落库 / 子代理收尾）可能还在跑，
 *  刚死的那一拍不拉（宁可晚一轮 tick）。与前端 STALE_TURN_MS 同口径 5 分钟。 */
const QUIET_MS = 5 * 60_000;

/** cron 会话的快速重试：首次失败 30s 后重试，连续失败指数退避到 10 分钟；
 *  会话稳定活着超过 60s 即视为健康，下次死亡立即续命（短周期任务不等冷却）。 */
const CRON_RETRY_BASE_MS = 30_000;
const CRON_HEALTHY_MS = 60_000;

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

interface ReviveState {
  lastAttemptAt: number;
  /** 连续拉起尝试次数（含未健康活过 60s 就再死）；用于指数退避。 */
  strikes: number;
  lastSuccessAt?: number;
}

interface ReviveLedger {
  sessions: Record<string, ReviveState>;
}

function readLedger(): ReviveLedger {
  const raw = readJsonLedger<{
    sessions?: Record<string, Partial<ReviveState>>;
    revivedAt?: Record<string, number>;
  }>(ledgerPath());
  const sessions: Record<string, ReviveState> = {};
  if (raw?.sessions && typeof raw.sessions === 'object') {
    for (const [id, value] of Object.entries(raw.sessions)) {
      if (!value || typeof value !== 'object') continue;
      if (typeof value.lastAttemptAt !== 'number' || !Number.isFinite(value.lastAttemptAt)) continue;
      sessions[id] = {
        lastAttemptAt: value.lastAttemptAt,
        strikes: typeof value.strikes === 'number' && value.strikes >= 0 ? value.strikes : 1,
        ...(typeof value.lastSuccessAt === 'number' && Number.isFinite(value.lastSuccessAt)
          ? { lastSuccessAt: value.lastSuccessAt }
          : {}),
      };
    }
  }
  // 旧账本（sessionId → 上次拉起时刻）兼容迁移
  if (raw?.revivedAt && typeof raw.revivedAt === 'object') {
    for (const [id, at] of Object.entries(raw.revivedAt)) {
      if (sessions[id] || typeof at !== 'number' || !Number.isFinite(at)) continue;
      sessions[id] = { lastAttemptAt: at, strikes: 1 };
    }
  }
  return { sessions };
}

/** cron 理由的退避冷却：strikes=0 立即可拉，之后 30s → 60s → … → 10min。 */
export function cronRetryCooldownMs(strikes: number): number {
  if (strikes <= 0) return 0;
  return Math.min(REVIVE_COOLDOWN_MS, CRON_RETRY_BASE_MS * 2 ** (strikes - 1));
}

export type ReviveCandidateRow = Pick<SessionRow, 'sessionId' | 'turnOpen' | 'lastSeenAt'> & {
  harness?: SessionRow['harness'];
  projectId?: number | null;
};

/**
 * 单会话的拉起判定（纯函数，测试直接喂行）：
 * - `revivedAt` 冷却命中 → null（刚拉过）
 * - 进程活着 / 判不了（三态 null）→ null
 * - 有活跃 cron → 'crons'（不等静默窗、回合开合/主动中断也不挡：定时任务要按点续命）
 * - 回合开着 + 超静默窗 → 'abnormalEnd'（主动中断且 reasons 不含 'aborted' → null）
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
    /** 该会话的活跃 cron 行数（activity 槽 cronsOf / durable 文件面）。 */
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
  if (input.cronCount > 0 && input.reasons.includes('crons')) return 'crons';
  const seen = Date.parse(row.lastSeenAt);
  if (!Number.isFinite(seen) || input.now - seen < quietMs) return null;
  if (row.turnOpen === true) {
    if (input.interrupted) {
      return input.reasons.includes('aborted') ? 'aborted' : null;
    }
    return input.reasons.includes('abnormalEnd') ? 'abnormalEnd' : null;
  }
  return null;
}

export interface SessionReviverHandle {
  /** 事件驱动唤醒（实例退出/重连后立刻补一拍，合并防抖）。 */
  kick(delayMs?: number): void;
  stop(): void;
}

export interface SessionReviverDeps {
  sessions: { listWithCounts(): ReviveCandidateRow[] };
  /** activity 槽 cron 账（快照语义见 activity-tracker）。 */
  cronsOf(sessionId: string): readonly unknown[];
  /** 文件面 durable cron 兜底（与 sweeper / 内存压力同一份；异步）。 */
  hasScheduledTasks?: (row: ReviveCandidateRow) => Promise<boolean> | boolean;
  /** 中断标记探测（session-probe）：晚于基准才非 null。 */
  interruptedAt(sessionId: string, lastMainEventAt: string): number | null;
  lastMainEventAtOf(sessionId: string): string | null;
  /** worker 读池的异步会话行 / 批量主回合时刻来源（缺席走同步单行）。 */
  listSessionsAsync?: () => Promise<ReviveCandidateRow[]>;
  lastMainEventAtManyAsync?: (sessionIds: readonly string[]) => Promise<Record<string, string>>;
  /** headless 实例绑定形态（unsettled / exited / none）：none 不拉；exited 仅普通会话不拉。 */
  headlessBindingOf(sessionId: string): HeadlessBinding;
  /** 拉起执行（createEnsureOpen 工厂）：单飞 + 等 SessionStart。 */
  ensureOpen(sessionId: string): Promise<EnsureOpenResult>;
  /** 拉起开始广播（前端终端按钮转 loading）；缺省静默。 */
  onOpening?: (sessionId: string) => void;
  /** 存活图（合并图，三态语义由 pidAliveOf 合成）。 */
  livenessOf(): Map<string, boolean>;
  /** 时间源（测试注入）；缺省 Date.now。 */
  now?: () => number;
  /** 拉起请求 settle 后唤醒（失败要按退避重新排期）。 */
  onWake?: () => void;
  /** 周期与首轮延迟注入（测试用）；缺省 60s 首轮 / 5min 周期。 */
  firstDelayMs?: number;
  intervalMs?: number;
}

/**
 * 两个 daemon 入口（生产 start.ts / dev dev-entry.ts）共用的装配点——入口漂移
 * 防线（SessionSweeper 同款）。启动 60s 后首轮（codex 锁探针 90s 宽限窗 + 探针
 * 缓存要时间预热，立刻跑会把「没探到」读成「死了」），之后与 SessionSweeper
 * 同周期 5 分钟一拍；另按实例退出事件立即补拍、按 cron 退避时间提前唤醒。
 */
export function startSessionReviver(deps: SessionReviverDeps): SessionReviverHandle {
  const firstDelay = deps.firstDelayMs ?? 60_000;
  const interval = deps.intervalMs ?? 5 * 60_000;
  let stopped = false;
  let timer: NodeJS.Timeout | null = null;
  let kickTimer: NodeJS.Timeout | null = null;
  let kickAt = 0;
  let running = false;
  let rerun = false;
  let reviver!: SessionReviver;
  const now = (): number => deps.now?.() ?? Date.now();
  const firstSweepAt = now() + firstDelay;

  const schedule = (ms: number): void => {
    if (stopped) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      void run();
    }, Math.max(1, Math.min(ms, interval)));
    timer.unref();
  };

  const handle: SessionReviverHandle = {
    kick(delayMs = 250) {
      if (stopped) return;
      const at = now() + Math.max(0, delayMs);
      if (kickTimer && kickAt <= at) return;
      if (kickTimer) clearTimeout(kickTimer);
      kickAt = at;
      kickTimer = setTimeout(() => {
        kickTimer = null;
        void run();
      }, Math.max(0, delayMs));
      kickTimer.unref();
    },
    stop() {
      stopped = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (kickTimer) {
        clearTimeout(kickTimer);
        kickTimer = null;
      }
    },
  };

  const run = async (): Promise<void> => {
    if (stopped) return;
    if (running) {
      rerun = true;
      return;
    }
    running = true;
    try {
      await reviver.sweep();
    } catch {
      /* sweep 内已吞；这里只防未捕获 rejection 打断定时器 */
    } finally {
      running = false;
    }
    if (stopped) return;
    if (rerun) {
      rerun = false;
      schedule(1);
      return;
    }
    const next = reviver.nextWakeAt;
    const t = now();
    const base = t < firstSweepAt ? firstSweepAt - t : interval;
    schedule(next != null && next > t ? Math.min(base, next - t) : base);
  };

  reviver = new SessionReviver({ ...deps, onWake: () => handle.kick() });
  schedule(firstDelay);
  return handle;
}

export class SessionReviver {
  private readonly opening = new Set<string>();
  private nextWake: number | null = null;

  constructor(private readonly deps: SessionReviverDeps) {}

  /** 最早需要再扫一次的时刻（cron 退避）；无则 null。 */
  get nextWakeAt(): number | null {
    return this.nextWake;
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private noteWake(at: number): void {
    if (!Number.isFinite(at)) return;
    const floor = Math.max(at, this.now() + 1);
    this.nextWake = this.nextWake == null ? floor : Math.min(this.nextWake, floor);
  }

  /** 扫一轮，返回拉起的会话数（幂等，可反复调用）。 */
  sweep(): number | Promise<number> {
    const asyncMode = !!(this.deps.listSessionsAsync || this.deps.hasScheduledTasks);
    if (!asyncMode) {
      const rows = this.deps.sessions.listWithCounts();
      return this.sweepRows(rows, null, this.trackedCronCounts(rows));
    }
    return (async () => {
      const rows = this.deps.listSessionsAsync
        ? await this.deps.listSessionsAsync()
        : this.deps.sessions.listWithCounts();
      const lastMain = this.deps.lastMainEventAtManyAsync
        ? await this.deps.lastMainEventAtManyAsync(rows.map((row) => row.sessionId))
        : null;
      return this.sweepRows(rows, lastMain, await this.cronCountsOf(rows));
    })();
  }

  private trackedCronCounts(rows: readonly ReviveCandidateRow[]): Map<string, number> {
    const counts = new Map<string, number>();
    for (const row of rows) {
      const n = this.deps.cronsOf(row.sessionId).length;
      if (n > 0) counts.set(row.sessionId, n);
    }
    return counts;
  }

  private async cronCountsOf(rows: readonly ReviveCandidateRow[]): Promise<Map<string, number>> {
    const counts = this.trackedCronCounts(rows);
    const settings = readDaemonSettingsSync().sessions?.autoRevive ?? DEFAULT_AUTO_REVIVE_SETTINGS;
    if (!settings.enabled || !settings.reasons.includes('crons')) return counts;
    for (const row of rows) {
      if (counts.has(row.sessionId)) continue;
      if (this.deps.headlessBindingOf(row.sessionId) === 'none') continue;
      if (!this.deps.hasScheduledTasks) continue;
      try {
        if (await this.deps.hasScheduledTasks(row)) counts.set(row.sessionId, 1);
      } catch {
        counts.set(row.sessionId, 1);
      }
    }
    return counts;
  }

  private sweepRows(
    rows: readonly ReviveCandidateRow[],
    lastMainById: Record<string, string> | null,
    cronCounts: ReadonlyMap<string, number>,
  ): number {
    let revived = 0;
    try {
      const now = this.now();
      this.nextWake = null;
      const liveness = this.deps.livenessOf();
      const ledger = readLedger();
      const settings = readDaemonSettingsSync().sessions?.autoRevive ?? DEFAULT_AUTO_REVIVE_SETTINGS;
      if (!settings.enabled) return 0;
      const reasons = settings.reasons;
      for (const row of rows) {
        const binding = this.deps.headlessBindingOf(row.sessionId);
        if (binding === 'none') continue;
        const cronCount = cronCounts.get(row.sessionId) ?? 0;
        const cronActive = cronCount > 0 && reasons.includes('crons');
        // 普通会话 exited = 用户关的终端，不自动拉；cron 会话即使 exited 也要续命。
        if (binding === 'exited' && !cronActive) continue;
        const rawAlive = pidAliveOf(row, liveness, now);
        // exited 是 Host 亲见的退出证据：liveness 豁免窗里的 null 按死处理（external
        // 真在跑时 liveness 会给 true，或 openSessionTerminal 的重复闸兜住）。
        const pidAlive = binding === 'exited' && rawAlive !== true ? false : rawAlive;
        const state = ledger.sessions[row.sessionId] ?? null;
        const healthy =
          cronActive &&
          state != null &&
          state.lastSuccessAt != null &&
          state.lastSuccessAt >= state.lastAttemptAt &&
          now - state.lastSuccessAt >= CRON_HEALTHY_MS;
        const strikes = healthy ? 0 : ((cronActive ? state?.strikes : 0) ?? 0);
        const revivedAt = healthy ? null : (state?.lastAttemptAt ?? null);
        const cooldownMs = cronActive ? cronRetryCooldownMs(strikes) : REVIVE_COOLDOWN_MS;
        const reason = reviveReasonOf(row, {
          now,
          revivedAt,
          cooldownMs,
          pidAlive,
          cronCount,
          interrupted:
            this.deps.interruptedAt(
              row.sessionId,
              (lastMainById?.[row.sessionId] ?? this.deps.lastMainEventAtOf(row.sessionId)) ??
                row.lastSeenAt,
            ) !== null,
          reasons,
        });
        if (reason === null) {
          if (cronActive && pidAlive === false && revivedAt != null && now - revivedAt < cooldownMs) {
            this.noteWake(revivedAt + cooldownMs);
          }
          continue;
        }
        if (this.opening.has(row.sessionId)) continue;
        ledger.sessions[row.sessionId] = {
          lastAttemptAt: now,
          strikes: strikes + 1,
          ...(state?.lastSuccessAt != null ? { lastSuccessAt: state.lastSuccessAt } : {}),
        };
        writeJsonLedger(ledgerPath(), ledger);
        revived++;
        this.deps.onOpening?.(row.sessionId);
        this.opening.add(row.sessionId);
        const attemptAt = now;
        let pending: Promise<EnsureOpenResult>;
        try {
          pending = Promise.resolve(this.deps.ensureOpen(row.sessionId));
        } catch (err) {
          pending = Promise.reject(err);
        }
        let succeeded = false;
        void pending
          .then((res) => {
            if (!res?.ok) return;
            succeeded = true;
            const latest = readLedger();
            const cur = latest.sessions[row.sessionId];
            if (!cur || cur.lastAttemptAt !== attemptAt) return;
            cur.lastSuccessAt = this.now();
            writeJsonLedger(ledgerPath(), latest);
          })
          .catch(() => {})
          .finally(() => {
            this.opening.delete(row.sessionId);
            if (!succeeded) this.deps.onWake?.();
          });
      }
    } catch {
      // 扫描失败静默：下一拍重试
    }
    return revived;
  }
}
