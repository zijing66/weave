import type { McpHttpContext, McpToolDef, McpToolRequest } from './registry.js';
import { api } from './api.js';

/**
 * 启动条目域内置 MCP 服务 `weave-launch`：项目启动条目的增删改查/运行/停止/状态
 * 全景。工具面只转发 daemon 自己的 HTTP API（`/launch/*` 项目 token 面，projectId
 * 只从 token 派生；superagent MCP 用本机令牌时走 `/projects/:id/launch/*` 同步
 * 语义）。执行裁决全在 launch/core.ts（cwd 校验、删除 409 闸、归属闸、spawn 前重读档）。
 */

const ENTRY_REF = { type: 'object', additionalProperties: true } as const;
const STATE_ENTRY_REF = { type: 'object', additionalProperties: true } as const;

const entryFields = {
  name: { type: 'string', description: 'short human label, e.g. "dev server"' },
  command: { type: 'string', description: 'shell command string, run with the platform shell' },
  cwd: { type: 'string', description: 'working directory relative to the project root (default "."; must stay inside the project)' },
  env: { type: 'object', additionalProperties: { type: 'string' }, description: 'extra env vars merged before server-injected WEAVE_* (which always win)' },
  target: { type: 'string', enum: ['web', 'external'], description: 'web = Runtime Host PTY (viewable/stoppable in the dashboard); external = an external terminal window (no exit tracking, cannot be stopped remotely)' },
  autostart: { type: 'boolean', description: 'start automatically when the runtime host connects (web target only)' },
  sandbox: { type: 'string', enum: ['none', 'light', 'strict'], description: 'resource-limit tier — resource limits, NOT a security boundary' },
  sandboxLimits: {
    type: 'object',
    properties: {
      memoryBytes: { type: 'number', description: 'strict-tier per-process memory cap in bytes (default 1 GiB when unset)' },
      cpuRate: { type: 'number', description: 'strict-tier CPU hard cap in 1/10000 of TOTAL machine capacity (2500 = 25% of all cores; 100..10000)' },
    },
    description: 'strict-tier numeric caps; only applied when sandbox=strict. Evaluate against the machine specs (totalMemoryBytes / logicalCores) before choosing — e.g. a dev server usually deserves more than the 1 GiB default; a CPU-bound batch job deserves a tighter cap.',
  },
} as const;

export const LAUNCH_TOOLS = [
  {
    name: 'launch_state',
    description:
      'Full launch picture of one project: every entry with its live instances and full instance history (status / exitCode / errorMessage / preview availability with reason and transport). Read this before and after launch_run — the run call returning 200 only means the instance was queued; the truth is the status here. Returns { entries: [{ entry, live, history }] }.',
    inputSchema: { type: 'object', required: ['projectId'], properties: { projectId: { type: 'number' } } },
    outputSchema: { type: 'object', properties: { entries: { type: 'array', items: STATE_ENTRY_REF } }, required: ['entries'] },
  },
  {
    name: 'launch_sandbox_capabilities',
    description:
      'Sandbox capability probe for this machine: which tiers are available (light/strict) with reasons when not, plus machine specs — totalMemoryBytes and logicalCores — to evaluate strict-tier caps against (cpuRate is 1/10000 of TOTAL capacity; memoryBytes is per-process bytes). Call before launch_create/launch_update with sandbox=strict. Returns { platform, light, strict, reasons, totalMemoryBytes, logicalCores }.',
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
      'Run a launch entry: starts the process (web target → Runtime Host PTY; external → an external terminal window). Parallel instances are allowed — running again just starts another one. Optional overrides apply to this run only. Returns { instanceId, target }; the instance starts async — confirm via launch_state.',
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
      "Stop a running launch instance (web target only — external instances have no handle and cannot be stopped remotely). Returns { ok }; 404 when the instance is unknown or belongs to another project, 409 when it already exited.",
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
