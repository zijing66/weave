import type { HookRule } from '@weavecode/core';
import { getHookDispatchStatePath } from '../db/paths.js';
import { readJsonLedger, writeJsonLedger } from '../db/json-ledger.js';

const DEDUPE_WINDOW_MS = 60_000;
/** classify 默认冷却：下游若是编排，跑完回投可能再触发一轮；默认 10 分钟内不重复。 */
export const CLASSIFY_COOLDOWN_MS = 10 * 60_000;

/** classify 的并发/冷却守卫键（与 webhook 规则 id 命名空间分开）。 */
export function classifyGuardKey(ruleId: string): string {
  return `classify:${ruleId}`;
}

/**
 * 分发冷却账面落盘（cache 档 JSON，原子写）：classify 冷却与 60s 去重池跨 daemon
 * 重启存活——重启归零会让下游回环闸失效一拍。坏值/缺文件 = 空账（行为同冷启动）。
 */
function loadDispatchState(): { lastClassifyAt: Map<string, number>; recentPool: Map<string, number> } {
  const lastClassifyAt = new Map<string, number>();
  const recentPool = new Map<string, number>();
  const o = readJsonLedger<Record<string, unknown>>(getHookDispatchStatePath());
  if (o && typeof o === 'object') {
    const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
    const now = Date.now();
    if (o.lastClassifyAt && typeof o.lastClassifyAt === 'object') {
      for (const [k, v] of Object.entries(o.lastClassifyAt as Record<string, unknown>)) {
        // 冷却早已过期的条目读进来也只会挡一拍（now - ts < cooldown 为假）：不留。
        if (num(v) && now - v < CLASSIFY_COOLDOWN_MS * 24) lastClassifyAt.set(k, v);
      }
    }
    if (o.recentPool && typeof o.recentPool === 'object') {
      for (const [k, v] of Object.entries(o.recentPool as Record<string, unknown>)) {
        if (num(v) && now - v < DEDUPE_WINDOW_MS) recentPool.set(k, v);
      }
    }
  }
  return { lastClassifyAt, recentPool };
}

/** 分发冷却与去重账（classify 冷却 + rule×session 60s 去重池，落盘跨重启）。 */
export class DispatchGuards {
  private readonly lastClassifyAt: Map<string, number>;
  private readonly recentPool: Map<string, number>;

  constructor() {
    const loaded = loadDispatchState();
    this.lastClassifyAt = loaded.lastClassifyAt;
    this.recentPool = loaded.recentPool;
  }

  /** classify 冷却是否仍在窗内。 */
  cooldownActive(rule: HookRule, now: number): boolean {
    if (rule.handler.type !== 'classify') return false;
    const guardKey = classifyGuardKey(rule.id);
    const cooldown = rule.handler.cooldownMs ?? CLASSIFY_COOLDOWN_MS;
    return now - (this.lastClassifyAt.get(guardKey) ?? 0) < cooldown;
  }

  /** 记下 classify 尝试时刻（防下游回环）。 */
  noteClassify(rule: HookRule, now: number): void {
    this.lastClassifyAt.set(classifyGuardKey(rule.id), now);
    this.persist();
  }

  /** 同 rule × session 60s 去重：true = 应跳过本规则（防注入指令再触发事件的递归风暴）。 */
  dedupe(rule: HookRule, sessionId: string | null, now: number): boolean {
    const key = `${rule.id}:${sessionId ?? ''}`;
    const last = this.recentPool.get(key);
    if (last !== undefined && now - last < DEDUPE_WINDOW_MS) return true;
    this.recentPool.set(key, now);
    this.trimDedupe(now);
    this.persist();
    return false;
  }

  private persist(): void {
    writeJsonLedger(getHookDispatchStatePath(), {
      lastClassifyAt: Object.fromEntries(this.lastClassifyAt),
      recentPool: Object.fromEntries(this.recentPool),
    });
  }

  /** 去重窗口 map 清理：只留窗口内条目，防长期运行无限增长。 */
  private trimDedupe(now: number): void {
    if (this.recentPool.size < 1000) return;
    for (const [key, ts] of this.recentPool) {
      if (now - ts >= DEDUPE_WINDOW_MS) this.recentPool.delete(key);
    }
  }
}
