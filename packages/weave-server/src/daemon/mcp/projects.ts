import { HARNESS_NAMES } from '@weavecode/core';
import type { McpHttpContext, McpToolDef, McpToolRequest } from './registry.js';
import { api } from './api.js';

/**
 * 项目域内置 MCP 服务 `weave-projects`：项目发现 / harness 配置（config 槽词表
 * 粒度）/ 插件装卸 / skill 清单 / 资源市场。工具面只转发 daemon 自己的 HTTP API，
 * **不缓存任何状态、不自带业务逻辑**——路径归属、托管键判据、词表白名单等一切
 * 裁决仍在 daemon。
 *
 * 边界（roadmap §六）：不暴露整键 raw JSON 写（web 的 raw 编辑器不在 MCP 复刻）、
 * 不暴露 profile 切换 / 覆盖类动作（那些走「先弹 diff 交用户确认」的既有裁决，
 * `confirm:true` 的直通口不给 MCP）。
 */

const qs = (params: Record<string, string | number | undefined>): string => {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== '') search.set(key, String(value));
  }
  const s = search.toString();
  return s ? `?${s}` : '';
};

const PROJECT_REF = { type: 'object', additionalProperties: true } as const;
const PLUGIN_REF = { type: 'object', additionalProperties: true } as const;
const SKILL_GROUP_REF = { type: 'object', additionalProperties: true } as const;
const MARKET_ITEM_REF = { type: 'object', additionalProperties: true } as const;

export const PROJECTS_TOOLS = [
  {
    name: 'list_projects',
    description:
      "List registered projects with initialized harnesses and capability info; resolve repository to projectId/path before starting or dispatching sessions. Optional case-insensitive query matches name or path substring; optional superagent=true/false filters by kind.",
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'case-insensitive substring of project name or path' },
        superagent: { type: 'boolean', description: 'filter superagent projects (true) or normal projects (false)' },
      },
    },
    outputSchema: {
      type: 'object',
      properties: { projects: { type: 'array', items: PROJECT_REF } },
      required: ['projects'],
    },
  },
  {
    name: 'get_project',
    description:
      "Get one project row (same fields as list_projects).",
    inputSchema: { type: 'object', required: ['projectId'], properties: { projectId: { type: 'number' } } },
    outputSchema: { type: 'object', properties: { project: PROJECT_REF }, required: ['project'] },
  },
  {
    name: 'resolve_task_project',
    description:
      "Resolve the owning project of a task by its target path before dispatching/creating a session. Paths under the superagent repo's projects/<project>/** belong to that <project> (records/tests/scripts), not to the superagent project; only superagent repo maintenance (teams/playbooks/agents/state/root files) maps to superagent. Returns projectId/projectName/projectPath/reason, or ok=false with reason.",
    inputSchema: {
      type: 'object',
      required: ['path'],
      properties: { path: { type: 'string', description: 'absolute path of the task target (file or directory)' } },
    },
    outputSchema: { type: 'object', additionalProperties: true },
  },
  {
    name: 'get_config_catalog',
    description:
      "Vocabulary of one harness config file (claude JSON / codex TOML); read before get_config/set_config.",
    inputSchema: {
      type: 'object',
      required: ['harness'],
      properties: {
        harness: { type: 'string', enum: [...HARNESS_NAMES] },
        file: { type: 'string', enum: ['user', 'project', 'projectLocal', 'global'], description: 'default user' },
      },
    },
    outputSchema: { type: 'object', additionalProperties: true },
  },
  {
    name: 'get_config',
    description:
      "Read one harness config file: values (vocabulary keys only), managed keys and snapshot drift; project/projectLocal need projectId.",
    inputSchema: {
      type: 'object',
      required: ['harness', 'file'],
      properties: {
        harness: { type: 'string', enum: [...HARNESS_NAMES] },
        file: { type: 'string', enum: ['user', 'project', 'projectLocal', 'global'] },
        projectId: { type: 'number', description: 'required for file=project/projectLocal' },
      },
    },
    outputSchema: { type: 'object', additionalProperties: true },
  },
  {
    name: 'set_config',
    description:
      "Write a draft of one config file (vocabulary keys; unknown keys preserved, backup kept, snapshot resynced). Does not support profile switching or file restore (those need UI diff confirmation).",
    inputSchema: {
      type: 'object',
      required: ['harness', 'file', 'values'],
      properties: {
        harness: { type: 'string', enum: [...HARNESS_NAMES] },
        file: { type: 'string', enum: ['user', 'project', 'projectLocal', 'global'] },
        projectId: { type: 'number' },
        values: { type: 'object', additionalProperties: true, description: 'full draft at catalog-key granularity' },
      },
    },
    outputSchema: { type: 'object', additionalProperties: true },
  },
  {
    name: 'list_plugins',
    description:
      "List weave plugins (builtin/user/project roots) with load status and rule counts.",
    inputSchema: { type: 'object', properties: {} },
    outputSchema: {
      type: 'object',
      properties: { plugins: { type: 'array', items: PLUGIN_REF } },
      required: ['plugins'],
    },
  },
  {
    name: 'install_plugin',
    description:
      "Install a weave plugin from a local directory or git URL, then reload.",
    inputSchema: { type: 'object', required: ['src'], properties: { src: { type: 'string' } } },
    outputSchema: {
      type: 'object',
      properties: {
        installed: { type: 'array', items: { type: 'object', additionalProperties: true } },
        warnings: { type: 'array', items: { type: 'string' } },
      },
      required: ['installed'],
    },
  },
  {
    name: 'uninstall_plugin',
    description:
      "Uninstall a weave plugin by id; 404 unknown.",
    inputSchema: { type: 'object', required: ['pluginId'], properties: { pluginId: { type: 'string' } } },
    outputSchema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
  },
  {
    name: 'list_skills',
    description:
      "List global host-agent skills grouped by personal dir or installed plugin (with pluginKey/enabled/harness).",
    inputSchema: {
      type: 'object',
      required: ['projectId'],
      properties: {
        projectId: { type: 'number' },
        harness: { type: 'string', enum: [...HARNESS_NAMES] },
      },
    },
    outputSchema: {
      type: 'object',
      properties: { groups: { type: 'array', items: SKILL_GROUP_REF } },
      required: ['groups'],
    },
  },
  {
    name: 'list_market_items',
    description:
      "List resource-market sources (managed copies vs legacy dirs) with asset-type tags; 503 when unavailable.",
    inputSchema: { type: 'object', properties: {} },
    outputSchema: {
      type: 'object',
      properties: { items: { type: 'array', items: MARKET_ITEM_REF } },
      required: ['items'],
    },
  },
  {
    name: 'new_session',
    description:
      "Start a new harness session in projectId (resolve from list_projects by path; never reuse or message a session from another project). Pass a task-specific title and record targetProjectId/projectPath/sessionId in the ledger. Opens a terminal if needed; optional worktree=true isolates a git worktree; optional target from list_terminals attaches as a split (gone/full target fails with reason). MCP-started sessions are taskbar-hidden by default (show via set_terminal_visibility). Session id is assigned on registration — claim by projectId+title in list_sessions, then verify_session_target. Use the host native channel to hand off work; send_message is only for cross-harness/cross-machine/no native channel. 501 when harness cannot start, 409 when not integrated or the project is superagent (superagent sessions are created manually from the dashboard only).",
    inputSchema: {
      type: 'object',
      required: ['projectId', 'harness'],
      properties: {
        projectId: { type: 'number' },
        harness: { type: 'string', enum: [...HARNESS_NAMES] },
        worktree: { type: 'boolean' },
        target: { type: 'string', description: 'targetId from list_terminals — attach into that tab as a split' },
        title: { type: 'string', description: 'rename the session to this after it registers (use the current task; required by coordinator dispatch policy)' },
        taskPath: { type: 'string', description: 'absolute path of the task target; server rejects (409) when its owning project differs from projectId (projects/<project>/** belongs to <project>, not superagent)' },
      },
    },
    outputSchema: { type: 'object', additionalProperties: true },
  },
  {
    name: 'list_terminals',
    description:
      "Attachable terminal targets (wezterm tabs, wt windows) with pane counts/titles; all=true includes other projects for cross-project splits; empty when none open or not enumerable.",
    inputSchema: {
      type: 'object',
      required: ['projectId'],
      properties: { projectId: { type: 'number' }, all: { type: 'boolean' } },
    },
    outputSchema: { type: 'object', additionalProperties: true },
  },
  {
    name: 'set_terminal_visibility',
    description:
      "Hide/show a project's terminal windows at OS level (win32 only), for one targetId or all windows.",
    inputSchema: {
      type: 'object',
      required: ['projectId', 'visibility'],
      properties: {
        projectId: { type: 'number' },
        targetId: { type: 'string', description: 'omit to toggle ALL of the project\'s open terminal windows' },
        visibility: { type: 'string', enum: ['hide', 'show'] },
      },
    },
    outputSchema: { type: 'object', additionalProperties: true },
  },
  {
    name: 'check_updates',
    description:
      "Detect drift between project assets and market/init sources (skills, mcp, files, plugin templates, init files); initVersionBehind suggests re-running weave init.",
    inputSchema: { type: 'object', required: ['projectId'], properties: { projectId: { type: 'number' } } },
    outputSchema: { type: 'object', additionalProperties: true },
  },
  {
    name: 'install_asset',
    description:
      "Install a market asset (scope project/user; skills/commands/agents/rules/mcp/workflows/output-styles).",
    inputSchema: {
      type: 'object',
      required: ['projectId', 'category', 'name', 'scope', 'source'],
      properties: {
        projectId: { type: 'number' },
        category: {
          type: 'string',
          enum: ['skill', 'mcp', 'command', 'agent', 'workflow', 'rule', 'output-style'],
        },
        name: { type: 'string' },
        scope: { type: 'string', enum: ['project', 'user'] },
        harness: { type: 'string', enum: [...HARNESS_NAMES] },
        source: { type: 'string', description: 'sourceDir (dir assets) / sourceFile (file assets) / mcpConfig JSON (mcp)' },
      },
    },
    outputSchema: { type: 'object', additionalProperties: true },
  },
] as const satisfies readonly McpToolDef[];

type Args = Record<string, unknown>;
const num = (v: unknown): number | undefined => (typeof v === 'number' ? v : undefined);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const idOf = (args: Args): number => num(args.projectId) ?? 0;

/** 配置视图的策展整形（profiles/backups/liveText 是 web 快照面板的专用字段）。 */
function configView(data: unknown): unknown {
  const v = data as Record<string, unknown>;
  return {
    path: v.path,
    exists: v.exists,
    values: v.values,
    managedKeys: v.managedKeys,
    drifted: v.drifted,
  };
}

/**
 * 工具 → 它转发的 daemon 请求（对账测试遍历这张映射，逐条比对 daemon 路由表）。
 */
export function toolRequest(name: string, args: Args): McpToolRequest {
  switch (name) {
    case 'list_projects':
      return { method: 'GET', path: '/projects' };
    case 'get_project':
      // 服务端没有单条 GET（只有列表）：按 id 过滤，找不到明确报错，
      // 绝不让 SPA 的 HTML 兜底页冒充项目行。
      return { method: 'GET', path: '/projects' };
    case 'resolve_task_project':
      return { method: 'GET', path: `/projects/resolve-task-project${qs({ path: str(args.path) })}` };
    case 'get_config_catalog':
      return {
        method: 'GET',
        path: `/harness-config/catalog${qs({ harness: str(args.harness), file: str(args.file) })}`,
      };
    case 'get_config':
      return {
        method: 'GET',
        path: `/harness-config${qs({
          harness: str(args.harness),
          file: str(args.file),
          projectId: num(args.projectId),
        })}`,
      };
    case 'set_config':
      return {
        method: 'PUT',
        path: '/harness-config/values',
        body: {
          harness: args.harness,
          file: args.file,
          ...(num(args.projectId) !== undefined ? { projectId: num(args.projectId) } : {}),
          values: args.values,
        },
      };
    case 'list_plugins':
      return { method: 'GET', path: '/hooks/plugins' };
    case 'install_plugin':
      return { method: 'POST', path: '/hooks/plugins', body: { src: args.src } };
    case 'uninstall_plugin':
      return { method: 'POST', path: `/hooks/plugins/${encodeURIComponent(str(args.pluginId) ?? '')}/uninstall` };
    case 'list_skills':
      return {
        method: 'GET',
        path: `/projects/${idOf(args)}/skills/global${qs({ harness: str(args.harness) })}`,
      };
    case 'list_market_items':
      return { method: 'GET', path: '/market' };
    case 'new_session':
      return {
        method: 'POST',
        path: `/projects/${idOf(args)}/new-session`,
        body: {
          harness: args.harness,
          ...(args.worktree === undefined ? {} : { worktree: args.worktree }),
          ...(args.target === undefined ? {} : { target: args.target }),
          ...(args.title === undefined ? {} : { title: args.title }),
          ...(args.taskPath === undefined ? {} : { taskPath: args.taskPath }),
          __viaMcp: true,
        },
      };
    case 'list_terminals':
      return {
        method: 'GET',
        path: `/projects/${idOf(args)}/terminals${args.all === true ? '?all=1' : ''}`,
      };
    case 'set_terminal_visibility':
      return {
        method: 'POST',
        path: args.targetId
          ? `/projects/${idOf(args)}/terminal-visibility`
          : '/terminals/visibility',
        body: args.targetId
          ? { targetId: args.targetId, visibility: args.visibility }
          : { visibility: args.visibility },
      };
    case 'check_updates':
      return { method: 'GET', path: `/projects/${idOf(args)}/updates` };
    case 'install_asset': {
      const category = str(args.category) ?? '';
      const isFileAsset = ['command', 'agent', 'rule', 'workflow', 'output-style'].includes(category);
      return {
        method: 'POST',
        path: `/projects/${idOf(args)}/install`,
        body: {
          category,
          name: args.name,
          scope: args.scope,
          ...(args.harness === undefined ? {} : { harness: args.harness }),
          // 目录资产走 sourceDir，文件资产走 sourceFile，MCP 走 mcpConfig JSON
          ...(category === 'mcp'
            ? { mcpConfig: args.source }
            : isFileAsset
              ? { sourceFile: args.source }
              : { sourceDir: args.source }),
        },
      };
    }
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

/** 转发回包的策展整形（token 等敏感/UI 专用字段不进 MCP 回包）。 */
function postProcess(name: string, data: unknown, args: Args): unknown {
  switch (name) {
    case 'list_projects': {
      const rows = (data as { projects: Array<Record<string, unknown>> }).projects;
      const query = str(args.query)?.trim().toLowerCase();
      const superagent = typeof args.superagent === 'boolean' ? args.superagent : undefined;
      return {
        projects: rows
          .filter((p) => {
            if (superagent !== undefined && (p.superagent === true) !== superagent) return false;
            if (!query) return true;
            return (
              String(p.name ?? '').toLowerCase().includes(query) ||
              String(p.path ?? '').toLowerCase().includes(query)
            );
          })
          .map((p) => ({
            id: p.id,
            path: p.path,
            name: p.name,
            source: p.source,
            registeredAt: p.registeredAt,
            lastSeenAt: p.lastSeenAt,
            archivedAt: p.archivedAt,
            hidden: p.hidden,
            superagent: p.superagent === true,
            harnesses: p.harnesses,
          })),
      };
    }
    case 'get_project': {
      const rows = (data as { projects: Array<Record<string, unknown>> }).projects;
      const found = rows.find((p) => p.id === num(args.projectId));
      if (!found) throw new Error(`Project not found: ${String(args.projectId)}`);
      const { projects: curated } = postProcess('list_projects', { projects: [found] }, args) as {
        projects: Array<Record<string, unknown>>;
      };
      return { project: curated[0] };
    }
    case 'get_config_catalog': {
      const v = data as Record<string, unknown>;
      return {
        supported: v.supported,
        ...(v.supported === true
          ? { rawFormat: v.rawFormat, files: v.files, keys: v.keys, envVars: v.envVars }
          : {}),
      };
    }
    case 'get_config':
    case 'set_config':
      return configView(data);
    case 'list_plugins': {
      const rows = (data as { plugins: Array<Record<string, unknown>> }).plugins;
      return {
        plugins: rows.map((p) => ({
          id: p.id,
          name: p.name,
          version: p.version,
          scope: p.scope,
          status: p.status,
          ruleCount: p.ruleCount,
          ...(p.error === undefined ? {} : { error: p.error }),
        })),
      };
    }
    case 'list_skills': {
      const groups = (data as { groups: Array<Record<string, unknown>> }).groups;
      return {
        groups: groups.map((g) => ({
          source: g.source,
          label: g.label,
          harness: g.harness,
          ...(g.pluginKey === undefined ? {} : { pluginKey: g.pluginKey }),
          ...(g.enabled === undefined ? {} : { enabled: g.enabled }),
          skills: (g.skills as Array<Record<string, unknown>>).map((s) => ({
            name: s.name,
            dir: s.dir,
            form: s.form,
          })),
        })),
      };
    }
    case 'list_market_items': {
      const items = (data as { items: Array<Record<string, unknown>> }).items;
      return {
        items: items.map((m) => ({
          id: m.id,
          kind: m.kind,
          path: m.path,
          managed: m.managed,
          builtin: m.builtin,
          ...(m.namespace === undefined ? {} : { namespace: m.namespace }),
          source: m.source,
          tags: m.tags,
        })),
      };
    }
    default:
      return data;
  }
}

export async function callTool(ctx: McpHttpContext, name: string, args: Args): Promise<unknown> {
  const req = toolRequest(name, args);
  const data = await api(ctx, req.method, req.path, req.body);
  return postProcess(name, data, args);
}
