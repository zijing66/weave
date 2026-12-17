import type { HookRule } from '@weavecode/core';
import type { HookDispatchRepository } from '../repositories/hook-dispatches.js';
import type { HookEventBus } from './bus.js';
import { runWebhook, type EventSummary } from './handlers/webhook.js';

const MAX_CONCURRENT_WEBHOOKS = 4;

export interface WebhookRunnerDeps {
  dispatches: HookDispatchRepository;
  bus: HookEventBus;
  /** 测试注入；缺省用全局 fetch。 */
  fetchImpl?: typeof fetch;
}

/** webhook 规则执行域：每规则防重入 + 全局并发闸（默认 4）+ 终态落库与广播。 */
export class WebhookRunner {
  private readonly running = new Set<string>();
  private active = 0;
  private readonly pending: Array<() => void> = [];

  constructor(private readonly deps: WebhookRunnerDeps) {}

  /** 占规则防重入位：false = 该规则已有一条在途，跳过。 */
  begin(ruleId: string): boolean {
    if (this.running.has(ruleId)) return false;
    this.running.add(ruleId);
    return true;
  }

  async run(rule: HookRule, summary: EventSummary, dispatchId: number): Promise<void> {
    await this.acquireSlot();
    try {
      const result = await runWebhook(rule, summary, this.deps.fetchImpl);
      this.deps.dispatches.updateStatus(dispatchId, {
        status: result.status,
        output: result.output ?? null,
        error: result.error ?? null,
        finished: true,
      });
      this.deps.bus.emit({
        kind: 'dispatch.finished',
        ruleId: rule.id,
        dispatchId,
        status: result.status,
        sessionId: summary.sessionId,
        at: new Date().toISOString(),
      });
    } catch (err) {
      this.deps.dispatches.updateStatus(dispatchId, {
        status: 'failed',
        error: String(err),
        finished: true,
      });
      this.deps.bus.emit({
        kind: 'dispatch.finished',
        ruleId: rule.id,
        dispatchId,
        status: 'failed',
        sessionId: summary.sessionId,
        at: new Date().toISOString(),
      });
    } finally {
      this.running.delete(rule.id);
      this.releaseSlot();
    }
  }

  /** 全局并发闸（默认 4）：超出则排队等待。 */
  private acquireSlot(): Promise<void> {
    if (this.active < MAX_CONCURRENT_WEBHOOKS) {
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
