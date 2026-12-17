import { getExtensionStatePath } from '../db/paths.js';
import { readJsonLedger, writeJsonLedger } from '../db/json-ledger.js';

/** 冷却：每绑定×会话 5s（Stop 与 SessionEnd 连拍不重复执行）。对齐编排 AUTO_FIRE_COOLDOWN_MS。 */
export const COOLDOWN_MS = 5_000;

/** 每绑定日执行上限（内存计数，UTC 日界；超记 skipped:capped）。 */
export const DAILY_EXECUTION_CAP = 200;

/** 失败告警：同绑定连续 N 次 failed → 提醒三腿发一条。 */
export const FAILURE_ALERT_STREAK = 3;

/**
 * 扩展执行闸账：冷却（绑定×会话）、日计数（绑定×UTC 日）、连败计数。
 * 日计数与连败落盘（重启后闸不归零）；冷却只在内存。
 */
export class ExtensionGateLedger {
  private readonly lastFiredAt = new Map<string, number>();
  private readonly dayCounts: Map<number, { day: string; n: number }>;
  private readonly failStreak: Map<number, number>;

  constructor(private readonly statePath: string = getExtensionStatePath()) {
    const loaded = readJsonLedger<{
      dayCounts?: Record<string, { day: string; n: number }>;
      failStreak?: Record<string, number>;
    }>(this.statePath);
    this.dayCounts = new Map(
      Object.entries(loaded?.dayCounts ?? {}).flatMap(([k, v]) =>
        typeof v?.day === 'string' && typeof v?.n === 'number' && Number.isInteger(Number(k))
          ? [[Number(k), v] as const]
          : [],
      ),
    );
    this.failStreak = new Map(
      Object.entries(loaded?.failStreak ?? {}).flatMap(([k, v]) =>
        typeof v === 'number' && Number.isInteger(Number(k)) ? [[Number(k), v] as const] : [],
      ),
    );
  }

  /** 闸账落盘（日频次 + 连败告警；失败静默——闸是防失控的增强，丢了退冷启动口径）。
   *  顺手淘汰非当日的 dayCounts（日界切换后旧日计数只剩占位语义）：账面不滚雪球。 */
  private persist(): void {
    const today = new Date().toISOString().slice(0, 10);
    for (const [id, c] of this.dayCounts) {
      if (c.day !== today) this.dayCounts.delete(id);
    }
    writeJsonLedger(this.statePath, {
      dayCounts: Object.fromEntries(this.dayCounts),
      failStreak: Object.fromEntries(this.failStreak),
    });
  }

  /** 冷却内（绑定×会话）→ true（本拍跳过且不记账）。 */
  inCooldown(bindingId: number, sessionId: string, now: number): boolean {
    return now - (this.lastFiredAt.get(`${bindingId}:${sessionId}`) ?? 0) < COOLDOWN_MS;
  }

  /** 日频次到顶（UTC 日界）→ true。 */
  dailyCapped(bindingId: number, now: number): boolean {
    const day = new Date(now).toISOString().slice(0, 10);
    const counter = this.dayCounts.get(bindingId);
    const count = counter && counter.day === day ? counter.n : 0;
    return count >= DAILY_EXECUTION_CAP;
  }

  /** 记一拍（冷却起算 + 日计数 +1 并落盘）。 */
  recordFire(bindingId: number, sessionId: string, now: number): void {
    const day = new Date(now).toISOString().slice(0, 10);
    const counter = this.dayCounts.get(bindingId);
    const count = counter && counter.day === day ? counter.n : 0;
    this.lastFiredAt.set(`${bindingId}:${sessionId}`, now);
    this.dayCounts.set(bindingId, { day, n: count + 1 });
    this.persist();
  }

  /** 成功清零连败计数（在 delivered 落定后才清——扇出前清会让告警永不到顶）。 */
  noteSuccess(bindingId: number): void {
    this.failStreak.delete(bindingId);
    this.persist();
  }

  /** 记一次失败；同绑定连续 N 次 → 返回 true（告警一次并清零）。 */
  noteFailure(bindingId: number): boolean {
    const streak = (this.failStreak.get(bindingId) ?? 0) + 1;
    this.failStreak.set(bindingId, streak);
    if (streak < FAILURE_ALERT_STREAK) {
      this.persist();
      return false;
    }
    this.failStreak.delete(bindingId);
    this.persist();
    return true;
  }
}
