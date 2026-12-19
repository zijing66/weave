/**
 * weave 自带、**由 daemon 托管**的 MCP 服务目录（Streamable HTTP）。
 *
 * **user 档安装入口已退役（E4）**：全集由 `rpg/provisioning.ts`（provisionRole /
 * scaffoldCoordinator）自动写进内建仓库的项目档 `.mcp.json`（令牌不进版本历史，
 * 托管 `.gitignore` 收 `.mcp.json` 一行）；资源管理里内置行只剩「随角色仓库自动
 * 配置」文案与存量 user 档装机的一次性迁移提示。端点 = daemon 的 `/mcp[/<server>]`
 * （`/mcp` 裸路径保留给编排，存量已装配置不断）。加一行前先在
 * `daemon/mcp/registry.ts` 注册实现。
 */
export interface BuiltinMcpServer {
  /** MCP 服务器名（写进配置的键）。 */
  name: string;
  /** 一句话说明（web 直接展示）。 */
  description: string;
  /** daemon 上的 MCP 端点路径。 */
  path: string;
}

export const BUILTIN_MCP_SERVERS: readonly BuiltinMcpServer[] = [
  {
    name: 'weave-orchestration',
    description:
      '编排的读写/校验/触发/运行日志（daemon 托管的 Streamable HTTP MCP；仅本机）。Orchestration read/write/validate/trigger/run logs (daemon-hosted Streamable HTTP MCP; local only).',
    path: '/mcp',
  },
  {
    name: 'weave-sessions',
    description:
      '活会话的观察/投递/问答/中断/订阅/改动汇总与全局检索（daemon 托管的 Streamable HTTP MCP；仅本机）。Observe/deliver/answer/interrupt/subscribe live sessions, summarize edits and search globally (local only).',
    path: '/mcp/sessions',
  },
  {
    name: 'weave-projects',
    description:
      '项目/harness 配置（词表粒度读写）/weave 插件装卸/skill 清单/资源市场（daemon 托管的 Streamable HTTP MCP；仅本机）。Project/harness config at vocabulary granularity, plugin install/uninstall, skill listing, resource market (local only).',
    path: '/mcp/projects',
  },
  {
    name: 'weave-events',
    description:
      '事件流查询/仪表盘总量与速率/接口日志/会话用量（daemon 托管的 Streamable HTTP MCP；仅本机）。Event stream queries, dashboard totals/rates, API logs, session usage (local only).',
    path: '/mcp/events',
  },
  {
    name: 'weave-launch',
    description:
      '项目启动条目的增删改查/运行/停止/状态全景（daemon 托管的 Streamable HTTP MCP；仅本机）。Project launch entries CRUD/run/stop/state (local only).',
    path: '/mcp/launch',
  },
  {
    name: 'weave-notify',
    description:
      '外发通知：发送组（任意内容发企微/飞书/钉钉群、飞书/钉钉应用、邮件，文本/Markdown/图片/文件/链接/卡片）+ 控制组（通道与三级通道选择/目标群增删改，仅 superagent 项目）；daemon 托管的 Streamable HTTP MCP；仅本机。Outbound notify: send group (any content to WeCom/Lark/DingTalk groups, Lark/DingTalk app bots, email as text/markdown/image/file/link/card) + control group (channel & scope/target management, superagent project only).',
    path: '/mcp/notify',
  },
  {
    name: 'weave-process-inject',
    description:
      '进程注入规则：读取/保存/增删改规则与恢复内置规则（给 agent 会话启动的进程补参数或环境变量，内置 Chromium CDP 规则）；daemon 托管的 Streamable HTTP MCP；仅本机。Process injection rules: read/save/add/update/delete rules and restore built-ins (append args or set env on processes launched by agent sessions; built-in Chromium CDP rule).',
    path: '/mcp/process-inject',
  },
];
