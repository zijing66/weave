import type { HookRule } from '@weavecode/core';
import { INJECTABLE_EVENTS, hookSourceHarness } from '@weavecode/core';
import type { NormalizedHookPayload } from './types.js';
import type { HookRuleRegistry } from './registry.js';
import type { ProjectRepository, ProjectRow } from '../repositories/projects.js';
import type { PluginStateRepository } from '../repositories/plugin-states.js';
import { effective, pluginsStateOf } from './plugin-project-state.js';
import type { EventSummary } from './handlers/webhook.js';
import { extractFilePath, isCrossProjectPath, matchesAnyGlob } from './match.js';
import type { Harness } from '@weavecode/core';

export interface DispatchMatchContext {
  project: ProjectRow;
  sessionId: string | null;
  payload: NormalizedHookPayload;
  source: Harness;
}

export interface DispatchMatchDeps {
  registry: HookRuleRegistry;
  /** D3 项目启用门控的全局回落源（plugin_states 行）；缺省不门控（现状语义）。 */
  pluginStates?: Pick<PluginStateRepository, 'get'>;
  projects: Pick<ProjectRepository, 'list'>;
}

/** 候选规则：事件索引（启用+priority 降序）→ 项目归属 → 过滤条件。 */
export function matchRules(deps: DispatchMatchDeps, ctx: DispatchMatchContext): HookRule[] {
  const states = deps.pluginStates;
  // 插件规则反向闭环：全局关时 loader 已把 rule.enabled 级联为 false，项目级显式
  // 启用必须能复活它——门控在场时候选含停用规则，enabled 与 effective 在此裁决。
  const projectPlugins = states ? pluginsStateOf(ctx.project.meta).enabled : null;
  // crossProjectOnly 需要的「其他项目路径」按 match 惰性取一次（避免每规则全表查）。
  let otherPaths: string[] | null = null;
  return deps.registry
    .candidates(ctx.payload.eventType, states ? { includeDisabled: true } : undefined)
    .filter((rule) => {
      // harness 首行过滤：'any' 跨 harness 命中；webhook 源（null）不按 harness 过滤。
      const ruleHarness = hookSourceHarness(rule.source);
      if (ruleHarness !== null && ruleHarness !== 'any' && ruleHarness !== ctx.source) return false;
      if (rule.projectId !== null && rule.projectId !== ctx.project.id) return false;
      if (rule.pluginId !== null) {
        // 仅项目显式启用才绕过 enabled 否决：无全局行时 effective 回落 true，
        // 不能反超 rule.enabled（manifest 默认关的 presets、规则级手动关保持不命中）；
        // 放行后由 effective 三分支全权（fail-closed，未注入 states = 不门控 = 现状语义）。
        if (!rule.enabled && projectPlugins?.[rule.pluginId] !== true) return false;
        if (states && !effective(ctx.project, rule.pluginId, { states })) return false;
      } else if (!rule.enabled) {
        return false; // 非插件规则维持 enabled 预滤（门控放开候选时在此补回）
      }
      const f = rule.filter;
      if (f.toolNames?.length) {
        if (!ctx.payload.toolName || !f.toolNames.includes(ctx.payload.toolName)) return false;
      }
      if (f.pathGlobs?.length) {
        const fp = extractFilePath(ctx.payload.toolInput);
        if (!fp || !matchesAnyGlob(fp, f.pathGlobs)) return false;
      }
      if (f.crossProjectOnly) {
        const fp = extractFilePath(ctx.payload.toolInput) ?? ctx.payload.cwd;
        if (!fp) return false;
        otherPaths ??= deps.projects
          .list()
          .map((p) => p.path)
          .filter((p) => p !== ctx.project.path);
        if (!isCrossProjectPath(fp, ctx.project.path, otherPaths)) return false;
      }
      return true;
    });
}

/** 该事件能否把插件的 additionalContext 交给会话（白名单按 harness 分表）。 */
export function isInjectable(ctx: DispatchMatchContext): boolean {
  const event = ctx.payload.eventType;
  return event !== null && (INJECTABLE_EVENTS[ctx.source] as readonly string[]).includes(event);
}

export function eventSummary(rule: HookRule, ctx: DispatchMatchContext): EventSummary {
  return {
    ruleId: rule.id,
    ruleName: rule.name,
    projectId: ctx.project.id,
    sessionId: ctx.sessionId,
    event: ctx.payload.eventType,
    toolName: ctx.payload.toolName,
    filePath: extractFilePath(ctx.payload.toolInput),
    cwd: ctx.payload.cwd,
    at: new Date().toISOString(),
  };
}
