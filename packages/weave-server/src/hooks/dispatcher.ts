import type { HookRule, HookDispatchStatus, HookDispatchMode } from '@weavecode/core';
import type { Harness } from '@weavecode/core';
import type { NormalizedHookPayload } from './types.js';
import type { HookRuleRegistry } from './registry.js';
import type { PluginHost, PluginHandler } from './plugin-types.js';
import type { HookDispatchRepository, HookDispatchRow } from '../repositories/hook-dispatches.js';
import type { SessionRepository } from '../repositories/sessions.js';
import type { HookEventBus } from './bus.js';
import type { ProjectRepository, ProjectRow } from '../repositories/projects.js';
import type { PluginStateRepository } from '../repositories/plugin-states.js';
import { readHooksEnabled } from '../daemon/settings.js';
import { DispatchGuards } from './dispatch-guards.js';
import { eventSummary, isInjectable, matchRules } from './dispatch-match.js';
import { syncSessionTitles } from './dispatch-title.js';
import { WebhookRunner } from './dispatch-webhook.js';
import { ClassifyRunner } from './dispatch-classify.js';
import { PluginRunner } from './dispatch-plugin.js';
import {
  DISPATCH_MARKER,
  extractFilePath,
  projectLabel,
  renderTemplate,
  templateVars,
} from './match.js';

export interface IngestContext {
  /** 本次 ingest 写入 hook_events 的行 id。 */
  eventId: number;
  project: ProjectRow;
  sessionId: string | null;
  payload: NormalizedHookPayload;
  /** 事件来源 harness（server.ts 传入 input.source）；规则 harness 过滤按此比对。 */
  source: Harness;
  /** hook-handler 的改名交付回执：随响应实际下发的 sessionTitle（未下发 = null）。 */
  deliveredTitle?: string | null;
}

/**
 * ingest 的注入产出。响应体通道已随 POST /hooks 移除（hook 文件化后注入走
 * mirror 本地渲染），本接口保留为消费侧的产出形态：additionalContext 仍是全部
 * 注入片段（语义不变），deferred 是 hook 无法当场交付的部分（plugin 产出、
 * crossProjectOnly 等未镜像规则），由消费侧写 outbox 顺延给下一次事件。
 */
export interface IngestOutcome {
  additionalContext?: string;
  sessionTitle?: string;
  deferred?: string;
}

/**
 * 插件注入阶段总预算：可注入事件的插件产出要走 outbox 顺延，消费路径仍按事件
 * 顺序 await（多规则串行不得无界堆积，原先每条规则各自 timeoutMs 默认 10s）。
 */
const PLUGIN_INJECT_BUDGET_MS = 3_000;

/**
 * 事件分发器：ingest 后同步匹配（纯内存索引）并按 handler 分发。
 *
 * - log：只发 bus 事件，不落 dispatch 行（高频防写放大）
 * - manual：入池 status=pending（等 dashboard 复制/拖拽执行）
 * - inject：入池 status=injected；注入本体由 hook 经 mirror 本地渲染交付
 *   （镜像外规则进 deferred → outbox 顺延）
 * - webhook：入池 status=running 后异步出站，信号量限并发
 * - plugin：可注入事件在消费路径上同步执行、产出进 deferred（outbox 顺延），
 *   整段共享预算；不可注入事件（PreToolUse/Notification 等）与 webhook 同款
 *   fire-and-forget——prompt 照常入池，只是晚一步落库
 *
 * 一切异常在内部吞掉并降级为「无动作」——分发失败永不影响 ingest。
 */
export class HookDispatcher {
  private readonly guards = new DispatchGuards();
  private readonly webhooks: WebhookRunner;
  private readonly classifiers: ClassifyRunner;
  private readonly plugins: PluginRunner;

  constructor(
    private readonly deps: {
      registry: HookRuleRegistry;
      dispatches: HookDispatchRepository;
      bus: HookEventBus;
      projects: ProjectRepository;
      /** 会话标题双向 rename（session_title diff + pending 下发）。 */
      sessions: SessionRepository;
      /** 插件宿主（plugin-loader）；缺省时 plugin 规则按无动作跳过。 */
      plugins?: PluginHost;
      /** D3 项目启用门控的全局回落源（plugin_states 行）；缺省不门控（现状语义）。 */
      pluginStates?: Pick<PluginStateRepository, 'get'>;
      /** 测试注入；缺省用全局 fetch。 */
      fetchImpl?: typeof fetch;
      /** classify：对某一轮 fork 无头子 agent 判定类别（装配侧 = edgeExtract.run）。 */
      classify?: (input: { sessionId: string; prompt: string }) => Promise<string | null>;
      /**
       * 宿主侧用户自定义名（titles 面；装配侧按会话 harness 分派，claude 无此
       * 通道恒 null）。读方向 diff 采纳：TUI 改名后下一次 hook 事件反显前端。
       */
      sessionTitleOf?: (sessionId: string) => Promise<string | null>;
      /** 当前名的记账来源（titles 面 `titleSourceOf`）：`user`/`hook` = 用户意志
       *  已落盘——hook 上报的滞后内存名不再回写（否则与已生效的改名拉锯跳变）。 */
      titleSourceOf?: (sessionId: string) => Promise<string | null>;
    },
  ) {
    this.webhooks = new WebhookRunner({
      dispatches: deps.dispatches,
      bus: deps.bus,
      fetchImpl: deps.fetchImpl,
    });
    this.classifiers = new ClassifyRunner({
      dispatches: deps.dispatches,
      bus: deps.bus,
      fetchImpl: deps.fetchImpl,
      classify: deps.classify,
    });
    this.plugins = new PluginRunner();
  }

  async onIngest(ctx: IngestContext): Promise<IngestOutcome> {
    try {
      if (!readHooksEnabled()) return {};

      // ⑦ 事件订阅转发：所有采集事件（不只命中规则的）fire-and-forget 通知插件。
      this.deps.plugins?.notifyEvent?.(ctx.payload.eventType, ctx.payload, ctx.sessionId);

      const outcome: IngestOutcome = {};
      const titleOutcome = await syncSessionTitles(this.deps, ctx);
      if (titleOutcome.sessionTitle !== undefined) outcome.sessionTitle = titleOutcome.sessionTitle;

      const rules = this.match(ctx);
      if (rules.length === 0) return outcome;

      const injected: string[] = [];
      const deferred: string[] = [];
      const now = Date.now();
      const pluginDeadline = now + PLUGIN_INJECT_BUDGET_MS;

      for (const rule of rules) {
        this.deps.bus.emit({
          kind: 'rule.matched',
          ruleId: rule.id,
          eventId: ctx.eventId,
          sessionId: ctx.sessionId,
          at: new Date(now).toISOString(),
        });

        if (rule.handler.type === 'log') continue;

        if (rule.handler.type === 'manual' || rule.handler.type === 'inject') {
          // 同 rule × session 60s 去重（防注入指令再触发事件造成递归风暴）
          if (this.guards.dedupe(rule, ctx.sessionId, now)) continue;

          const prompt =
            renderTemplate(
              rule.handler.template,
              templateVars({
                event: ctx.payload.eventType,
                tool: ctx.payload.toolName,
                filePath: extractFilePath(ctx.payload.toolInput),
                cwd: ctx.payload.cwd,
                session: ctx.sessionId,
                project: projectLabel(ctx.project.path),
                rule: rule.name,
              }),
            ) + `\n${DISPATCH_MARKER}`;

          const status: HookDispatchStatus = rule.handler.type === 'inject' ? 'injected' : 'pending';
          this.createDispatch(rule, ctx, {
            prompt,
            status,
            mode: rule.handler.type === 'inject' ? 'auto' : 'manual',
          });
          if (rule.handler.type === 'inject') {
            // hook 只本地渲染镜像内的规则；crossProjectOnly 未镜像 → 注入顺延
            if (rule.filter.crossProjectOnly) deferred.push(prompt);
            else injected.push(prompt);
          }
          continue;
        }

        if (rule.handler.type === 'webhook') {
          if (!this.webhooks.begin(rule.id)) continue; // 每规则防重入
          const row = this.createDispatch(rule, ctx, {
            prompt: `webhook ${rule.handler.url}`,
            status: 'running',
            mode: 'auto',
          });
          this.deps.bus.emit({
            kind: 'dispatch.started',
            ruleId: rule.id,
            dispatchId: row.id,
            sessionId: ctx.sessionId,
            at: new Date().toISOString(),
          });
          void this.webhooks.run(rule, eventSummary(rule, ctx), row.id);
          continue;
        }

        if (rule.handler.type === 'classify') {
          const text = this.turnText(ctx);
          if (!text) continue;
          const handler = rule.handler;
          const lowered = text.toLowerCase();
          if (
            handler.prefilter &&
            handler.prefilter.length > 0 &&
            !handler.prefilter.some((k) => lowered.includes(k.toLowerCase()))
          ) {
            continue;
          }
          if (this.guards.cooldownActive(rule, now)) continue;
          if (!this.classifiers.begin(rule.id)) continue;
          this.guards.noteClassify(rule, now);
          const row = this.createDispatch(rule, ctx, {
            prompt: `classify → ${handler.routes.map((r) => r.label).join('/')}`,
            status: 'running',
            mode: 'auto',
          });
          this.deps.bus.emit({
            kind: 'dispatch.started',
            ruleId: rule.id,
            dispatchId: row.id,
            sessionId: ctx.sessionId,
            at: new Date().toISOString(),
          });
          void this.classifiers.run(rule, ctx.sessionId, row.id, text, eventSummary(rule, ctx));
          continue;
        }

        if (rule.handler.type === 'plugin') {
          // 插件处理器与 inject/manual 同防（60s 去重防递归、timeoutMs 超时、
          // catch-all 不影响 ingest）；返回 prompt 入池、additionalContext 注入
          // 但同样要求事件在白名单内。
          const host = this.deps.plugins;
          if (!host) continue;
          const impl = host.getHandler(rule.handler.pluginId, rule.handler.handlerType);
          if (!impl) continue;

          if (this.guards.dedupe(rule, ctx.sessionId, now)) continue;

          // 不可注入：响应体里带不走任何东西 → 不占响应路径（同 webhook）。
          if (!isInjectable(ctx)) {
            void this.runPluginDetached(rule, ctx, host, impl);
            continue;
          }

          // 可注入：注入必须同步，但受整段预算约束，超预算即放弃本条注入。
          const budgetMs = pluginDeadline - Date.now();
          if (budgetMs <= 0) continue;
          const result = await this.plugins.execute(rule, ctx, host, impl, budgetMs);
          if (!result) continue;
          if (result.prompt) {
            this.createDispatch(rule, ctx, {
              prompt: result.prompt + `\n${DISPATCH_MARKER}`,
              status: 'pending',
              mode: 'auto',
            });
          }
          // 插件注入是消费期才产出的，hook 早退出了 → 一律 outbox 顺延
          if (result.additionalContext) deferred.push(result.additionalContext);
        }
      }

      if (injected.length > 0 || deferred.length > 0) {
        outcome.additionalContext = [...injected, ...deferred].join('\n\n');
      }
      if (deferred.length > 0) outcome.deferred = deferred.join('\n\n');
      return outcome;
    } catch {
      return {}; // 分发失败永不影响 ingest
    }
  }

  /** 入池 + 广播 dispatch.created（inject/manual/webhook/plugin 四路共用的建池路径）。 */
  private createDispatch(
    rule: HookRule,
    ctx: IngestContext,
    input: { prompt: string; status: HookDispatchStatus; mode: HookDispatchMode },
  ): HookDispatchRow {
    const row = this.deps.dispatches.insert({
      ruleId: rule.id,
      eventId: ctx.eventId,
      sessionId: ctx.sessionId,
      ...input,
    });
    this.deps.bus.emit({
      kind: 'dispatch.created',
      ruleId: rule.id,
      dispatchId: row.id,
      status: input.status,
      mode: row.mode,
      sessionId: ctx.sessionId,
      at: row.startedAt,
    });
    return row;
  }

  private match(ctx: IngestContext): HookRule[] {
    return matchRules(
      {
        registry: this.deps.registry,
        pluginStates: this.deps.pluginStates,
        projects: this.deps.projects,
      },
      ctx,
    );
  }

  /** 不可注入事件的插件执行：fire-and-forget，prompt 照常入池（晚一步落库）。 */
  private async runPluginDetached(
    rule: HookRule,
    ctx: IngestContext,
    host: PluginHost,
    impl: PluginHandler,
  ): Promise<void> {
    try {
      const result = await this.plugins.execute(rule, ctx, host, impl);
      if (!result?.prompt) return;
      this.createDispatch(rule, ctx, {
        prompt: result.prompt + `\n${DISPATCH_MARKER}`,
        status: 'pending',
        mode: 'auto',
      });
    } catch {
      // fire-and-forget：失败不冒泡（对齐「分发失败永不影响 ingest」）
    }
  }

  /** 本轮的最终输出（Stop 的 last_assistant_message）；没有就当不适用。 */
  private turnText(ctx: IngestContext): string {
    const raw = (ctx.payload as { raw?: Record<string, unknown> }).raw;
    const value = raw?.last_assistant_message;
    return typeof value === 'string' ? value.trim() : '';
  }
}
