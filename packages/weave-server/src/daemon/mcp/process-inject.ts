import type { McpHttpContext, McpToolDef, McpToolRequest } from './registry.js';
import { api } from './api.js';

/**
 * 进程注入域内置 MCP 服务 `weave-process-inject`：读取/整份保存/恢复内置规则。
 * 工具面只转发 daemon 自己的 HTTP API（`/process-inject`），规则归一化与快照
 * 同步由 REST 路由完成；单条增删改由调用方读—改—存（不重复实现业务逻辑）。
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
      'Replace the whole process-injection configuration. enabled is the master switch; rules is the full rule list. Each rule: { id, name, description?, enabled, match: { command? (regex on executable basename), argsAll?, argsNone?, env? }, inject: { args?, env? } }. Injected args are idempotent (same flag already present is skipped); env values override. Read process_inject_get first when adding/updating/removing one rule, then save the full list. Returns { processInject }.',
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
    name: 'process_inject_reset_builtins',
    description:
      'Restore any missing built-in rules (currently builtin-cdp-chromium) without removing user rules. Returns { processInject }.',
    inputSchema: { type: 'object', properties: {} },
    outputSchema: RESULT_SCHEMA,
  },
] as const satisfies readonly McpToolDef[];

type Args = Record<string, unknown>;

interface ProcessInjectBundle {
  processInject: { enabled: boolean; rules: Array<Record<string, unknown>> };
}

/** 对账映射：单请求工具给精确请求。 */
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
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

export async function callTool(ctx: McpHttpContext, name: string, args: Args): Promise<unknown> {
  const req = toolRequest(name, args);
  return api<ProcessInjectBundle>(ctx, req.method, req.path, req.body);
}
