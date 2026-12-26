import type { McpHttpContext, McpToolDef, McpToolRequest } from './registry.js';
import { api } from './api.js';
import { LAUNCH_STATE_URI } from './builtin-domain-cards.js';

/**
 * 启动条目域内置 MCP 服务 `weave-launch`：项目启动条目的增删改查/运行/停止/状态
 * 全景。工具面只转发 daemon 自己的 HTTP API（`/launch/*` 项目 token 面，projectId
 * 只从 token 派生；superagent MCP 用本机令牌时走 `/projects/:id/launch/*` 同步
 * 语义）。执行裁决全在 launch/core.ts（cwd 校验、删除 409 闸、归属闸、spawn 前重读档）。
 */

const ENTRY_REF = { type: 'object', additionalProperties: true } as const;
const STATE_ENTRY_REF = { type: 'object', additionalProperties: true } as const;

const entryFields = {
  name: { type: 'string', description: 'short label' },
  command: { type: 'string', description: 'shell command' },
  cwd: { type: 'string', description: 'project-relative cwd (default .)' },
  env: { type: 'object', additionalProperties: { type: 'string' }, description: 'extra env vars' },
  target: { type: 'string', enum: ['web', 'external'], description: 'web = Runtime Host PTY; external = terminal window' },
  autostart: { type: 'boolean', description: 'start when the runtime host connects (web only)' },
  sandbox: { type: 'string', enum: ['none', 'light', 'strict'], description: 'resource-limit tier, not a security boundary' },
  sandboxLimits: {
    type: 'object',
    properties: {
      memoryBytes: { type: 'number', description: 'strict-tier memory cap in bytes (default 1 GiB)' },
      cpuRate: { type: 'number', description: 'strict-tier CPU cap per 10000 of total capacity (100..10000)' },
    },
    description: 'strict-tier numeric caps; evaluate against machine specs first.',
  },
} as const;

export const LAUNCH_TOOLS = [
  {
    name: 'launch_state',
    description:
      'Project launch picture: entries with live instances and instance history. Call after launch_run to confirm state. Returns { entries: [{ entry, live, history }] }.',
    inputSchema: { type: 'object', required: ['projectId'], properties: { projectId: { type: 'number' } } },
    outputSchema: { type: 'object', properties: { entries: { type: 'array', items: STATE_ENTRY_REF } }, required: ['entries'] },
    _meta: { ui: { resourceUri: LAUNCH_STATE_URI, visibility: ['model', 'app'] } },
  },
  {
    name: 'launch_sandbox_capabilities',
    description:
      'Probe sandbox tiers and machine specs (totalMemoryBytes, logicalCores) before strict-tier launch_create/update. Returns { platform, light, strict, reasons, totalMemoryBytes, logicalCores }.',
    inputSchema: { type: 'object', required: ['projectId'], properties: { projectId: { type: 'number' } } },
    outputSchema: { type: 'object', additionalProperties: true },
  },
  {
    name: 'launch_create',
    description:
      'Create a launch entry (a reusable project start command). Returns { entry }; 400 on invalid fields (cwd escaping the project, bad target/sandbox enum), 404 when the project is unknown.',
    inputSchema: { type: 'object', required: ['projectId', 'name', 'command'], properties: { projectId: { type: 'number' }, ...entryFields } },
    outputSchema: { type: 'object', properties: { entry: ENTRY_REF }, required: ['entry'] },
  },
  {
    name: 'launch_update',
    description:
      'Update a launch entry (partial: only the given fields change). Returns { entry }; 404 when the entry id is unknown.',
    inputSchema: {
      type: 'object',
      required: ['projectId', 'entryId'],
      properties: { projectId: { type: 'number' }, entryId: { type: 'string' }, ...entryFields },
    },
    outputSchema: { type: 'object', properties: { entry: ENTRY_REF }, required: ['entry'] },
  },
  {
    name: 'launch_delete',
    description:
      'Delete a launch entry. Returns { ok }; 409 while the entry still has live instances (stop them first), 404 when unknown.',
    inputSchema: {
      type: 'object',
      required: ['projectId', 'entryId'],
      properties: { projectId: { type: 'number' }, entryId: { type: 'string' } },
    },
    outputSchema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
  },
  {
    name: 'launch_run',
    description:
      'Run a launch entry (parallel instances allowed). Returns { instanceId, target }; starts async — confirm via launch_state.',
    inputSchema: {
      type: 'object',
      required: ['projectId', 'entryId'],
      properties: {
        projectId: { type: 'number' },
        entryId: { type: 'string' },
        target: { type: 'string', enum: ['web', 'external'] },
        sandbox: { type: 'string', enum: ['none', 'light', 'strict'] },
      },
    },
    outputSchema: { type: 'object', properties: { instanceId: { type: 'string' }, target: { type: 'string' } }, required: ['instanceId', 'target'] },
  },
  {
    name: 'launch_stop',
    description:
      'Stop a running web launch instance. Returns { ok }; 404 unknown, 409 already exited.', 
    inputSchema: {
      type: 'object',
      required: ['projectId', 'instanceId'],
      properties: { projectId: { type: 'number' }, instanceId: { type: 'string' } },
    },
    outputSchema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
  },
] as const satisfies readonly McpToolDef[];

type Args = Record<string, unknown>;
const num = (v: unknown): number | undefined => (typeof v === 'number' ? v : undefined);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const pid = (args: Args): number => num(args.projectId) ?? 0;

const base = (args: Args): string => (pid(args) > 0 ? `/projects/${pid(args)}/launch` : '/launch');

/** 工具 → 它转发的 daemon 请求（对账测试遍历这张映射，逐条比对 daemon 路由表）。 */
export function toolRequest(name: string, args: Args): McpToolRequest {
  switch (name) {
    case 'launch_state':
      return { method: 'GET', path: `${base(args)}/state` };
    case 'launch_sandbox_capabilities':
      return { method: 'GET', path: `${base(args)}/sandbox-capabilities` };
    case 'launch_create':
      return {
        method: 'POST',
        path: `${base(args)}/entries`,
        body: {
          name: args.name,
          command: args.command,
          ...(args.cwd === undefined ? {} : { cwd: args.cwd }),
          ...(args.env === undefined ? {} : { env: args.env }),
          ...(args.target === undefined ? {} : { target: args.target }),
          ...(args.autostart === undefined ? {} : { autostart: args.autostart }),
          ...(args.sandbox === undefined ? {} : { sandbox: args.sandbox }),
          ...(args.sandboxLimits === undefined ? {} : { sandboxLimits: args.sandboxLimits }),
        },
      };
    case 'launch_update':
      return {
        method: 'PUT',
        path: `${base(args)}/entries/${encodeURIComponent(str(args.entryId) ?? '')}`,
        body: {
          ...(args.name === undefined ? {} : { name: args.name }),
          ...(args.command === undefined ? {} : { command: args.command }),
          ...(args.cwd === undefined ? {} : { cwd: args.cwd }),
          ...(args.env === undefined ? {} : { env: args.env }),
          ...(args.target === undefined ? {} : { target: args.target }),
          ...(args.autostart === undefined ? {} : { autostart: args.autostart }),
          ...(args.sandbox === undefined ? {} : { sandbox: args.sandbox }),
          ...(args.sandboxLimits === undefined ? {} : { sandboxLimits: args.sandboxLimits }),
        },
      };
    case 'launch_delete':
      return { method: 'DELETE', path: `${base(args)}/entries/${encodeURIComponent(str(args.entryId) ?? '')}` };
    case 'launch_run':
      return {
        method: 'POST',
        path: `${base(args)}/entries/${encodeURIComponent(str(args.entryId) ?? '')}/run`,
        body: {
          ...(args.target === undefined ? {} : { target: args.target }),
          ...(args.sandbox === undefined ? {} : { sandbox: args.sandbox }),
        },
      };
    case 'launch_stop':
      return { method: 'POST', path: `${base(args)}/instances/${encodeURIComponent(str(args.instanceId) ?? '')}/stop` };
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

export async function callTool(ctx: McpHttpContext, name: string, args: Args): Promise<unknown> {
  const req = toolRequest(name, args);
  return api(ctx, req.method, req.path, req.body);
}
