import type { McpHttpContext, McpToolDef, McpToolRequest } from './registry.js';
import { api } from './api.js';

/**
 * 进程注入域内置 MCP 服务 `weave-process-inject`：读取/保存规则、增删改单条规则、
 * 恢复内置规则。工具面只转发 daemon 自己的 HTTP API（`/process-inject`），
 * 规则归一化与快照同步由 REST 路由完成。
 */

const RULE_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    id: { type: 'string' },
    name: { type: 'string' },
    description: { type: 'string' },
    enabled: { type: 'boolean' },
    builtin: { type: 'boolean' },
    match: {
      type: 'object',
      additionalProperties: true,
      properties: {
        command: { type: 'string', description: 'regex matched against executable basename (case-insensitive)' },
        argsAll: { type: 'array', items: { type: 'string' }, description: 'every regex must match at least one arg' },
        argsNone: { type: 'array', items: { type: 'string' }, description: 'no regex may match any arg' },
        env: { type: 'object', additionalProperties: { type: 'string' } },
      },
    },
    inject: {
      type: 'object',
      additionalProperties: true,
      properties: {
        args: { type: 'array', items: { type: 'string' }, description: 'args to append (idempotent by flag)' },
        env: { type: 'object', additionalProperties: { type: 'string' } },
      },
    },
  },
} as const;

const RESULT_SCHEMA = {
  type: 'object',
  properties: { processInject: { type: 'object', additionalProperties: true } },
  required: ['processInject'],
} as const;

export const PROCESS_INJECT_TOOLS = [
  {
    name: 'process_inject_get',
    description:
      'Read the global process-injection configuration: { processInject: { enabled, rules } }. Rules append args and/or set env vars on processes launched by agent sessions (weave Runtime Host sessions + their Node descendants). Built-in rule builtin-cdp-chromium adds --remote-debugging-port=0 to Chromium processes launched with --remote-debugging-pipe. Returns { processInject }.',
    inputSchema: { type: 'object', properties: {} },
    outputSchema: RESULT_SCHEMA,
  },
  {
    name: 'process_inject_save',
    description:
      'Replace the whole process-injection configuration. enabled is the master switch; rules is the full rule list. Each rule: { id, name, description?, enabled, match: { command? (regex on executable basename), argsAll?, argsNone?, env? }, inject: { args?, env? } }. Injected args are idempotent (same flag already present is skipped); env values override. Returns { processInject }.',
    inputSchema: {
      type: 'object',
      required: ['enabled', 'rules'],
      properties: {
        enabled: { type: 'boolean' },
        rules: { type: 'array', items: RULE_SCHEMA },
      },
    },
    outputSchema: RESULT_SCHEMA,
  },
  {
    name: 'process_inject_add_rule',
    description:
      'Append one rule to the process-injection configuration without replacing existing rules. Provide rule fields directly (name + match + inject; id is generated when omitted). Read process_inject_get first to see existing rules. Returns { processInject, rule }.',
    inputSchema: {
      type: 'object',
      required: ['name', 'match', 'inject'],
      properties: {
        id: { type: 'string' },
        name: { type: 'string' },
        description: { type: 'string' },
        enabled: { type: 'boolean' },
        match: RULE_SCHEMA.properties.match,
        inject: RULE_SCHEMA.properties.inject,
      },
    },
    outputSchema: {
      type: 'object',
      properties: {
        processInject: { type: 'object', additionalProperties: true },
        rule: { type: 'object', additionalProperties: true },
      },
      required: ['processInject', 'rule'],
    },
  },
  {
    name: 'process_inject_update_rule',
    description:
      'Update one rule by id (shallow merge of provided fields; match/inject objects replace their previous value). Read process_inject_get first. Returns { processInject }.',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'string' },
        name: { type: 'string' },
        description: { type: 'string' },
        enabled: { type: 'boolean' },
        match: RULE_SCHEMA.properties.match,
        inject: RULE_SCHEMA.properties.inject,
      },
    },
    outputSchema: RESULT_SCHEMA,
  },
  {
    name: 'process_inject_delete_rule',
    description: 'Delete one rule by id. Returns { processInject }.',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: { id: { type: 'string' } },
    },
    outputSchema: RESULT_SCHEMA,
  },
  {
    name: 'process_inject_reset_builtins',
    description:
      'Restore any missing built-in rules (currently builtin-cdp-chromium) without removing user rules. Returns { processInject }.',
    inputSchema: { type: 'object', properties: {} },
    outputSchema: RESULT_SCHEMA,
  },
] as const satisfies readonly McpToolDef[];

type Args = Record<string, unknown>;
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

interface ProcessInjectBundle {
  processInject: { enabled: boolean; rules: Array<Record<string, unknown>> };
}

function ruleFromArgs(args: Args): Record<string, unknown> {
  const rule: Record<string, unknown> = {
    id: str(args.id) ?? `rule-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    name: str(args.name) ?? '',
    ...(str(args.description) === undefined ? {} : { description: str(args.description) }),
    enabled: typeof args.enabled === 'boolean' ? args.enabled : true,
    match: args.match ?? {},
    inject: args.inject ?? {},
  };
  return rule;
}

/** 对账映射：单请求工具给精确请求；多步工具给其读取路径（命中路由即可）。 */
export function toolRequest(name: string, args: Args): McpToolRequest {
  switch (name) {
    case 'process_inject_get':
      return { method: 'GET', path: '/process-inject' };
    case 'process_inject_save':
      return {
        method: 'PUT',
        path: '/process-inject',
        body: { enabled: args.enabled, rules: args.rules },
      };
    case 'process_inject_reset_builtins':
      return { method: 'POST', path: '/process-inject/reset-builtins' };
    case 'process_inject_add_rule':
    case 'process_inject_update_rule':
    case 'process_inject_delete_rule':
      return { method: 'GET', path: '/process-inject' };
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

export async function callTool(ctx: McpHttpContext, name: string, args: Args): Promise<unknown> {
  if (name === 'process_inject_get') {
    return api<ProcessInjectBundle>(ctx, 'GET', '/process-inject');
  }
  if (name === 'process_inject_save') {
    return api<ProcessInjectBundle>(ctx, 'PUT', '/process-inject', {
      enabled: args.enabled,
      rules: args.rules,
    });
  }
  if (name === 'process_inject_reset_builtins') {
    return api<ProcessInjectBundle>(ctx, 'POST', '/process-inject/reset-builtins');
  }
  if (name === 'process_inject_add_rule') {
    const current = await api<ProcessInjectBundle>(ctx, 'GET', '/process-inject');
    const rule = ruleFromArgs(args);
    if (current.processInject.rules.some((r) => r.id === rule.id)) {
      throw new Error(`Rule id already exists: ${String(rule.id)}`);
    }
    const rules = [...current.processInject.rules, rule];
    const saved = await api<ProcessInjectBundle>(ctx, 'PUT', '/process-inject', {
      enabled: current.processInject.enabled,
      rules,
    });
    const savedRule = saved.processInject.rules.find((r) => r.id === rule.id) ?? rule;
    return { processInject: saved.processInject, rule: savedRule };
  }
  if (name === 'process_inject_update_rule') {
    const id = str(args.id) ?? '';
    const current = await api<ProcessInjectBundle>(ctx, 'GET', '/process-inject');
    if (!current.processInject.rules.some((r) => r.id === id)) {
      throw new Error(`Rule not found: ${id}`);
    }
    const rules = current.processInject.rules.map((rule) => {
      if (rule.id !== id) return rule;
      return {
        ...rule,
        ...(args.name === undefined ? {} : { name: args.name }),
        ...(args.description === undefined ? {} : { description: args.description }),
        ...(args.enabled === undefined ? {} : { enabled: args.enabled }),
        ...(args.match === undefined ? {} : { match: args.match }),
        ...(args.inject === undefined ? {} : { inject: args.inject }),
      };
    });
    return api<ProcessInjectBundle>(ctx, 'PUT', '/process-inject', {
      enabled: current.processInject.enabled,
      rules,
    });
  }
  if (name === 'process_inject_delete_rule') {
    const id = str(args.id) ?? '';
    const current = await api<ProcessInjectBundle>(ctx, 'GET', '/process-inject');
    if (!current.processInject.rules.some((r) => r.id === id)) {
      throw new Error(`Rule not found: ${id}`);
    }
    const rules = current.processInject.rules.filter((rule) => rule.id !== id);
    return api<ProcessInjectBundle>(ctx, 'PUT', '/process-inject', {
      enabled: current.processInject.enabled,
      rules,
    });
  }
  throw new Error(`Unknown tool: ${name}`);
}
