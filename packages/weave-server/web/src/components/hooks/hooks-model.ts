import type { Harness } from '@weavecode/core/harness';
import {
  hookEventsOf,
  hookSourceHarness,
  normalizeHookRuleSource,
  type HandlerConfig,
  type HookRule,
  type HookRuleSource,
} from '@/lib/api';
import { HARNESS_ORDER } from '@/lib/harness-meta';
import type { MessageKey } from '@/i18n/dict';
import {
  Bot,
  Brain,
  Hand,
  Puzzle,
  ScrollText,
  Webhook,
  type LucideIcon,
} from 'lucide-react';

/** 表单可编辑的处理器（classify 只由 API/内置规则创建，表单只读展示）。 */
export const HANDLER_TYPES = ['log', 'webhook', 'inject', 'manual', 'plugin'] as const;
export type FormHandlerType = (typeof HANDLER_TYPES)[number];

export const HANDLER_LABEL_KEYS: Record<HandlerConfig['type'], MessageKey> = {
  log: 'hooks.handler.log',
  webhook: 'hooks.handler.webhook',
  inject: 'hooks.handler.inject',
  manual: 'hooks.handler.manual',
  plugin: 'hooks.handler.plugin',
  classify: 'hooks.handler.classify',
};

export const HANDLER_TIP_KEYS: Record<HandlerConfig['type'], MessageKey> = {
  log: 'hooks.handlerLogTip',
  webhook: 'hooks.handlerWebhookTip',
  inject: 'hooks.handlerInjectTip',
  manual: 'hooks.handlerManualTip',
  plugin: 'hooks.handlerPluginTip',
  classify: 'hooks.handlerClassifyTip',
};

export const HANDLER_ICONS: Record<HandlerConfig['type'], LucideIcon> = {
  log: ScrollText,
  webhook: Webhook,
  inject: Bot,
  manual: Hand,
  plugin: Puzzle,
  classify: Brain,
};

/** 规则来源的两种可编辑形（webhook 形一期不开放编辑）。 */
export const SOURCE_KINDS: Array<HookRuleSource['kind']> = ['hook-event', 'claude-event'];

/** 规则 harness 过滤选项 = 名表 + any（加 harness 自动跟随）。 */
export const HARNESS_OPTIONS: Array<Harness | 'any'> = [...HARNESS_ORDER, 'any'];

export function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export function splitList(s: string): string[] {
  return s
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);
}

/** App 在规则增删改后收到此事件 → 刷新分类卡计数。 */
export function notifyRulesChanged(): void {
  window.dispatchEvent(new Event('weave:rules-changed'));
}

export interface RuleFormState {
  name: string;
  projectId: number | null;
  sourceKind: 'hook-event' | 'claude-event';
  harness: Harness | 'any';
  event: string;
  toolNames: string;
  pathGlobs: string;
  crossProjectOnly: boolean;
  /** classify 规则只读展示，表单不覆盖（避免保存时把处理器降级成 inject）。 */
  handlerType: Exclude<HandlerConfig['type'], 'classify'>;
  template: string;
  url: string;
  secret: string;
  pluginId: string;
  pluginHandlerType: string;
  record: boolean;
  enabled: boolean;
}

export function defaultEventFor(harness: Harness | 'any'): string {
  const events = hookEventsOf(harness);
  return events.includes('PostToolUse') ? 'PostToolUse' : events[0] ?? '';
}

export function emptyForm(defaultProjectId: number | null, harness: Harness | 'any'): RuleFormState {
  return {
    name: '',
    projectId: defaultProjectId,
    sourceKind: 'hook-event',
    harness,
    event: defaultEventFor(harness),
    toolNames: '',
    pathGlobs: '',
    crossProjectOnly: false,
    handlerType: 'manual',
    template: '',
    url: '',
    secret: '',
    pluginId: '',
    pluginHandlerType: '',
    record: true,
    enabled: true,
  };
}

export function formFromRule(rule: HookRule): RuleFormState {
  const handler = rule.handler;
  const src = normalizeHookRuleSource(rule.source);
  const harness = hookSourceHarness(rule.source) ?? 'any';
  return {
    name: rule.name,
    projectId: rule.projectId,
    sourceKind: rule.source.kind === 'claude-event' ? 'claude-event' : 'hook-event',
    harness,
    event: src.kind === 'hook-event' ? src.event : defaultEventFor(harness),
    toolNames: (rule.filter.toolNames ?? []).join(', '),
    pathGlobs: (rule.filter.pathGlobs ?? []).join(', '),
    crossProjectOnly: rule.filter.crossProjectOnly ?? false,
    handlerType: handler.type === 'classify' ? 'inject' : handler.type,
    template: handler.type === 'inject' || handler.type === 'manual' ? handler.template : '',
    url: handler.type === 'webhook' ? handler.url : '',
    secret: handler.type === 'webhook' ? (handler.secret ?? '') : '',
    pluginId: handler.type === 'plugin' ? handler.pluginId : '',
    pluginHandlerType: handler.type === 'plugin' ? handler.handlerType : '',
    record: rule.record,
    enabled: rule.enabled,
  };
}
