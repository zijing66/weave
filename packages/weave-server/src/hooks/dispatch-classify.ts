import type { HookRule } from '@weavecode/core';
import type { HookDispatchRepository } from '../repositories/hook-dispatches.js';
import type { HookEventBus } from './bus.js';
import { postJson, type EventSummary } from './handlers/webhook.js';
import { classifyGuardKey } from './dispatch-guards.js';

/** 从判定输出里取标签：优先首个 JSON 的 label，退而正则。 */
export function parseClassifyLabel(answer: string | null | undefined): string | null {
  if (!answer) return null;
  const json = answer.match(/\{[\s\S]*\}/);
  if (json) {
    try {
      const value = JSON.parse(json[0]) as { label?: unknown };
      if (typeof value.label === 'string' && value.label.trim()) return value.label.trim();
    } catch {
      // 落到正则
    }
  }
  const m = /label\s*[:=]\s*"?([A-Za-z0-9_-]+)/i.exec(answer);
  return m ? m[1]! : null;
}

export interface ClassifyRunnerDeps {
  dispatches: HookDispatchRepository;
  bus: HookEventBus;
  fetchImpl?: typeof fetch;
  /** classify：对某一轮 fork 无头子 agent 判定类别（装配侧 = edgeExtract.run）。 */
  classify?: (input: { sessionId: string; prompt: string }) => Promise<string | null>;
}

/** classify 规则执行域：每规则防重入 + fork 判定 + 命中标签出站 POST。 */
export class ClassifyRunner {
  private readonly running = new Set<string>();

  constructor(private readonly deps: ClassifyRunnerDeps) {}

  /** 占规则防重入位：false = 该规则已有一条在途，跳过。 */
  begin(ruleId: string): boolean {
    const key = classifyGuardKey(ruleId);
    if (this.running.has(key)) return false;
    this.running.add(key);
    return true;
  }

  /** classify：fork 一个无头回合判定类别 → 命中标签就出站 POST 到下游。 */
  async run(
    rule: HookRule,
    sessionId: string | null,
    dispatchId: number,
    text: string,
    summary: EventSummary,
  ): Promise<void> {
    const handler = rule.handler;
    if (handler.type !== 'classify') return;
    const guardKey = classifyGuardKey(rule.id);
    try {
      const answer = await this.deps.classify?.({
        sessionId: sessionId ?? '',
        prompt: `${handler.prompt}\n\n本轮最终输出：\n${text.slice(0, 8_000)}`,
      });
      const label = parseClassifyLabel(answer);
      const route = label
        ? handler.routes.find((r) => r.label.toLowerCase() === label.toLowerCase())
        : undefined;
      if (!route) {
        this.deps.dispatches.updateStatus(dispatchId, {
          status: 'succeeded',
          output: label ? `label=${label} (no route)` : 'no label',
          finished: true,
        });
        this.deps.bus.emit({
          kind: 'dispatch.finished',
          ruleId: rule.id,
          dispatchId,
          status: 'succeeded',
          sessionId,
          at: new Date().toISOString(),
        });
        return;
      }
      const result = await postJson(
        route.url,
        route.secret,
        { ...summary, label, verdict: answer?.slice(0, 500) },
        this.deps.fetchImpl,
      );
      this.deps.dispatches.updateStatus(dispatchId, {
        status: result.status,
        output: `label=${label} ${result.output ?? ''}`.trim(),
        error: result.error ?? null,
        finished: true,
      });
      this.deps.bus.emit({
        kind: 'dispatch.finished',
        ruleId: rule.id,
        dispatchId,
        status: result.status,
        sessionId,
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
        sessionId,
        at: new Date().toISOString(),
      });
    } finally {
      this.running.delete(guardKey);
    }
  }
}
