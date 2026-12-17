import type { HookRule } from '@weavecode/core';
import type { NormalizedHookPayload } from './types.js';
import type { PluginHost, PluginHandler, PluginHandlerResult } from './plugin-types.js';
import { createPluginLogger } from './plugin-types.js';

const MAX_CONCURRENT_PLUGINS = 4;

export interface PluginRunContext {
  payload: NormalizedHookPayload;
}

/** 插件处理器执行域：并发闸（默认 4）+ timeoutMs 竞速超时（与注入预算取小者）。 */
export class PluginRunner {
  private active = 0;
  private readonly pending: Array<() => void> = [];

  /**
   * 执行插件处理器：timeoutMs 竞速超时（`budgetMs` = 本次可用预算，取两者更小者），
   * 任何异常/超时返回 undefined（不注入不入池）。并发闸的排队时间计入同一次竞速，
   * 排到后照常执行，超时被弃的那次由自己 finally 释放槽位（不会漏槽）。
   */
  async execute(
    rule: HookRule,
    ctx: PluginRunContext,
    host: PluginHost,
    impl: PluginHandler,
    budgetMs?: number,
  ): Promise<PluginHandlerResult | undefined> {
    if (rule.handler.type !== 'plugin') return undefined;
    const { pluginId } = rule.handler;
    const logger = createPluginLogger(pluginId);
    const timeoutMs = budgetMs === undefined ? rule.timeoutMs : Math.min(rule.timeoutMs, budgetMs);
    let timer: NodeJS.Timeout | undefined;
    try {
      const execution = (async () => {
        await this.acquireSlot();
        try {
          return await impl.execute({
            event: ctx.payload,
            rule,
            config: host.getConfig(pluginId),
            logger,
          });
        } finally {
          this.releaseSlot();
        }
      })();
      const result = await Promise.race([
        execution,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('plugin handler timeout')), timeoutMs);
        }),
      ]);
      if (result && typeof result === 'object') return result as PluginHandlerResult;
      return undefined;
    } catch {
      return undefined; // 插件失败永不影响 ingest（与 catch-all 语义一致）
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** 插件执行并发闸（默认 4）：超出则排队等待。 */
  private acquireSlot(): Promise<void> {
    if (this.active < MAX_CONCURRENT_PLUGINS) {
      this.active++;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.pending.push(() => {
        this.active++;
        resolve();
      });
    });
  }

  private releaseSlot(): void {
    this.active--;
    const next = this.pending.shift();
    if (next) next();
  }
}
