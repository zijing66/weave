/**
 * assets 面：资产分类、落盘目录与 MCP 配置表示法
 */

import type { Harness, ToolScope } from '@weavecode/core';
import type { FileAssetCategory } from '../shared/file-specs.js';

/**
 * 资产落盘表面查询（批 4a 补全）：「某 harness 的资产落哪 / 怎么分类」的知识
 * 从 server 六处散落收敛进本接口的实现（`claude/assets.ts` / `codex/assets.ts`），
 * server 保留原函数名作薄委托——`fileAssetTargetDir` / `skillsDirFor` /
 * `classifyAgent` / `shouldIgnore` / global-config skills 常量 / codex-toml 路径。
 */
/**
 * 一条 MCP 服务器的通用形（各 harness 的落盘表示法不同：claude 是 JSON 的
 * `mcpServers[name]`，codex 是 TOML 的 `[mcp_servers.<name>]`——表示法归实现方）。
 * 类型住这里而非 server：它出现在 [[AssetSurface]] 的方法签名上，server 反向
 * import 会绕回来。
 */
export interface McpStdioConfig {
  command: string;
  args?: string[];
  env?: Record<string, string>;
}

/**
 * Streamable HTTP 形态（daemon 托管的 MCP 用这一形）：`url` 即端点，
 * `headers` 是客户端要带的头（本机令牌走它），`bearerTokenEnvVar` 只有 codex
 * 支持（Bearer 必须来自环境变量，不许写死明文）。判别靠 `'command' in cfg`。
 */
export interface McpHttpConfig {
  url: string;
  /** 宿主自己的传输标签（claude 会写 `"type": "http"`），原样保留。 */
  type?: string;
  headers?: Record<string, string>;
  bearerTokenEnvVar?: string;
}

export type McpServerConfig = McpStdioConfig | McpHttpConfig;

/** 观测到的资产文件粗分类（watch 缓存、全局文件资产树与分类器共用）。 */
export type AssetCategory =
  | 'skill'
  | 'command'
  | 'agent'
  | 'helper'
  | 'settings'
  | 'mcp'
  | 'workflow'
  | 'rule'
  | 'output-style'
  | 'instructions'
  // plugin = 插件包内一切文件；mods = 含非空 modules 的插件包全部文件
  // （同一文件的双 tag 由 web 表达，server 只给 sniff 后的单一 verdict）。
  | 'plugin'
  | 'mods'
  | 'other';

/** 全局文件资产树的白名单目录：目录名（相对 harness 全局根）+ 其下文件的资产分类。 */
export interface GlobalFileAssetDir {
  dir: string;
  category: AssetCategory;
}

export interface AssetSurface {
  /** 所属 harness——按序遍历多个 surface 时回指归属（`classifyAgent` 消费）。 */
  readonly harness: Harness;

  /** 某资产类别在指定 scope 的目标目录；无该表面则抛错（同 `fileAssetTargetDir` 语义）。 */
  targetDir(
    category: FileAssetCategory,
    scope: 'project' | 'user',
    projectPath: string,
    homedir: string,
  ): string;

  /**
   * 项目内 skills 根（相对项目根，posix 分隔）：[0] 为安装写入目标，其后为
   * 只读的生态共用根（Codex 的 `.agents/skills`——它自己两处都读；installer/
   * classifier 消费）。
   */
  projectSkillsRoots(): string[];

  /**
   * 全局 skills 根（绝对路径）：[0] 为安装写入目标，其后为只读遗留根
   * （Codex 的 deprecated `~/.codex/skills`；global-config 消费）。
   */
  globalSkillsRoots(homedir: string): string[];

  /**
   * 全局文件资产树的白名单目录（相对 harness 全局根目录，如 claude 的
   * `commands`/`agents`/`plugins`）及其资产分类；缺省 = 该 harness 无全局文件资产面。
   */
  globalFileAssetDirs?(): GlobalFileAssetDir[];

  /** 全局文件资产树的白名单文件（相对 harness 全局根目录）；缺省 = 无。 */
  globalFileAssetFiles?(): string[];

  /** weave 增量编辑的用户级配置文件（Claude `~/.claude/settings.json`；Codex `~/.codex/config.toml`）。 */
  userConfigFile(homedir: string): string;

  /**
   * MCP 服务器的可配置范围（project = 项目 `.mcp.json` / local = 宿主运行时
   * 的项目私有段 / user = 用户级配置），空数组 = 该 harness 无 MCP 面。
   * 安装属性矩阵与 web 能力判定共源。
   */
  mcpScopes(): ToolScope[];

  /**
   * MCP 配置落点（安装属性矩阵的范围落点提示数据源）：project = 项目内文件
   * 相对路径（posix）、local/user = 用户级配置文件绝对路径；该 harness 无此
   * scope 的 MCP 面 → undefined。web 按行渲染提示，不自拼 harness 路径。
   */
  mcpDest(scope: ToolScope, homedir: string): string | undefined;

  /**
   * 读某 scope 的 MCP 服务器映射（该 harness 无此 scope / 文件缺失 → 空对象）。
   * 表示法归实现方：调用方只认名字与 `McpServerConfig`，不碰文件。
   */
  mcpRead(
    scope: ToolScope,
    projectPath: string,
    homedir: string,
  ): Promise<Record<string, McpServerConfig>>;

  /** 写/覆盖一条（scope 必须在 `mcpScopes()` 内，否则抛）。 */
  mcpWrite(
    scope: ToolScope,
    projectPath: string,
    homedir: string,
    name: string,
    config: McpServerConfig,
  ): Promise<void>;

  /** 删一条；返回是否真删掉了（false → 调用方给 404）。 */
  mcpRemove(
    scope: ToolScope,
    projectPath: string,
    homedir: string,
    name: string,
  ): Promise<boolean>;

  /**
   * MCP 启停覆盖面（哪些 scope 有「装了还能整体开关」的宿主语义；缺省 = 无——
   * 装了即生效）。claude = `['project']`（settings.json 的 enabledMcpjsonServers
   * 族）；行装配据此决定挂不挂 enable 列，不再按 harness 名硬判。
   */
  mcpEnableScopes?(): ToolScope[];

  /**
   * 读某项目 MCP 启停覆写（键形归 harness：claude = settings.json 的
   * enableAllProjectMcpServers / enabledMcpjsonServers / disabledMcpjsonServers
   * 三键族）。无此面的 harness 不实现（mcpEnableScopes 缺省即无覆写面）。
   */
  mcpEnableRead?(projectPath: string): Promise<{
    overrides: Record<string, 'enabled' | 'disabled' | 'default'>;
    enableAll: boolean;
  }>;

  /** 写/清一条启停覆写；state = 'default' 即两数组都除名。 */
  mcpEnableWrite?(
    projectPath: string,
    name: string,
    state: 'enabled' | 'disabled' | 'default',
  ): Promise<void>;

  /**
   * 宿主插件缓存根（Claude `~/.claude/plugins/cache`；Codex `~/.codex/plugins/cache`）；
   * 无插件机制的 harness 返回 undefined。全局技能枚举与「某路径归属谁」消费。
   */
  pluginCacheDir?(homedir: string): string;

  /**
   * 路径归属：该相对路径（posix 已归一）是否认领为本 harness 表面
   * （`classifyAgent` 消费——按注册序找首个认领者，无人认领 = null）。
   */
  classify(relPath: string): boolean;

  /**
   * watch 忽略：本 harness 视角下该相对路径是否不在观测集
   * （`shouldIgnore` 消费——两面取 AND，任一 surface 观测即保留；
   * 项目根与 `.weave` 是中立规则，留在 server 的 `shouldIgnore`）。
   */
  ignore(relPath: string): boolean;
}
