/**
 * weave 自带、**由 daemon 托管**的 MCP 服务目录（Streamable HTTP）。
 *
 * 归一档：daemon 托管的 HTTP MCP；编排域工具面只给 superagent 项目，其余为通用面。
 * 内建仓库项目档由 `rpg/provisioning.ts` 自动写入对应子集（`weave-orchestration`
 * 只给 superagent；角色仓拿 `weave-sessions` / `weave-projects` / `weave-events` /
 * `weave-notify` 发送面）；普通项目默认走 skill/REST，需要时经
 * `POST /projects/:id/mcp/builtin` 按项目安装通用子集（项目 token，不落本机令牌）。
 * 端点 = daemon 的 `/mcp[/<server>]`（`/mcp` 裸路径保留给编排，存量已装配置不断）。
 * 加一行前先在 `daemon/mcp/registry.ts` 注册实现。
 */
export interface BuiltinMcpServer {
  /** MCP 服务器名（写进配置的键）。 */
  name: string;
  /** 一句话说明（web 直接展示）。 */
  description: string;
  /** daemon 上的 MCP 端点路径。 */
  path: string;
  /** superagent 专用面（目前只有编排）；其余是通用面。 */
  audience: 'superagent' | 'universal';
  /** 内建角色仓自动物化时是否带上（发送面可通用，控制组仍由 REST 闸判 superagent）。 */
  roleRepo: boolean;
}

export const BUILTIN_MCP_SERVERS: readonly BuiltinMcpServer[] = [
  {
    name: 'weave-orchestration',
    description:
      '编排的读写/校验/触发/运行日志（daemon 托管的 Streamable HTTP MCP；仅 superagent 项目）。Orchestration read/write/validate/trigger/run logs (daemon-hosted Streamable HTTP MCP; superagent only).',
    path: '/mcp',
    audience: 'superagent',
    roleRepo: false,
  },
  {
    name: 'weave-sessions',
    description:
      '活会话的观察/投递/问答/中断/订阅/改动汇总与检索，含超级代理会话跨项目元信息读写与决策模型候选判断（get/save/consider_session_project_context，仅模型可见），以及交互式 MCP App 卡片（request_user_input 提问表单、list_questions 待答问题作答）（项目 token 调用时只作用于本项目；superagent 可跨项目）。Observe/deliver/answer/interrupt/subscribe live sessions, maintain superagent session cross-project metadata via decision model, with interactive MCP App cards and search (project-scoped unless superagent).',
    path: '/mcp/sessions',
    audience: 'universal',
    roleRepo: true,
  },
  {
    name: 'weave-projects',
    description:
      '项目列表（支持 query 与 superagent 过滤）/harness 配置（词表粒度读写）/weave 插件装卸/skill 清单/资源市场（项目 token 调用时项目与会话资源限本项目；插件与市场为全局面）。Projects (query and superagent filters), harness config at vocabulary granularity, plugin install/uninstall, skill listing, resource market (project-scoped unless superagent).',
    path: '/mcp/projects',
    audience: 'universal',
    roleRepo: true,
  },
  {
    name: 'weave-events',
    description:
      '事件流查询/仪表盘总量与速率/接口日志/会话用量（项目 token 调用时事件与会话用量限本项目）。Event stream queries, dashboard totals/rates, API logs, session usage (project-scoped unless superagent).',
    path: '/mcp/events',
    audience: 'universal',
    roleRepo: true,
  },
  {
    name: 'weave-launch',
    description:
      '项目启动条目的增删改查/运行/停止/状态全景（项目 token 调用时只作用于本项目）。Project launch entries CRUD/run/stop/state with interactive MCP App launch state/control card (project-scoped unless superagent).',
    path: '/mcp/launch',
    audience: 'universal',
    roleRepo: false,
  },
  {
    name: 'weave-notify',
    description:
      '外发通知：发送组（任意内容发企微/飞书/钉钉群、飞书/钉钉应用、邮件，文本/Markdown/图片/文件/链接/卡片，所有项目可用）+ 控制组（通道与三级通道选择/目标群增删改，仅 superagent 项目）；daemon 托管的 Streamable HTTP MCP。Outbound notify: send group (any content to WeCom/Lark/DingTalk groups, Lark/DingTalk app bots, email as text/markdown/image/file/link/card; all projects) + interactive notify_compose composer card + control group (channel & scope/target management; superagent only).',
    path: '/mcp/notify',
    audience: 'universal',
    roleRepo: true,
  },
  {
    name: 'weave-process-inject',
    description:
      '进程注入规则：读取/保存/恢复内置规则（给 agent 会话启动的进程补参数或环境变量，内置 Chromium CDP 规则）；daemon 托管的 Streamable HTTP MCP。Process injection rules: read/save/restore built-ins (append args or set env on processes launched by agent sessions; built-in Chromium CDP rule).',
    path: '/mcp/process-inject',
    audience: 'universal',
    roleRepo: false,
  },

  {
    name: 'weave-architecture',
    description:
      '架构索引面：概览/模块/符号检索/变更上下文/索引状态/依赖/证据/影响/校验/知识提案与审批（含提案与运行时证据 MCP App 审批卡）/Provider/工作区比较/运行时证据提案、查询与审批（项目 token 调用时只作用于本项目，同一项目内闭环）。Architecture index surface: overview, modules, symbol search, change context, status, dependencies, evidence, impact, check, knowledge proposal list/get/decide, providers, workspace compare and runtime evidence propose/list/decide (project-scoped unless superagent).',
    path: '/mcp/architecture',
    audience: 'universal',
    roleRepo: false,
  },
];

export function builtinMcpForRole(): readonly BuiltinMcpServer[] {
  return BUILTIN_MCP_SERVERS.filter((s) => s.roleRepo);
}
