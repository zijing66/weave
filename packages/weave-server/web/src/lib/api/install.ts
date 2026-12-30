/** 安装域：单文件资产类别、安装请求体、能力矩阵与 MCP 配置表示。 */

import type {
  Harness,
  HarnessCompaction,
  HarnessLifecycle,
  HarnessSessionControl,
} from '@weavecode/core/harness';
import type { EnableOverride, ToolStateRow } from '@weavecode/core/tool';
import { apiFetch, API_BASE } from './client';
import type { AssetAgent } from './assets';
import type { StatuslineNamedColor } from './statusline';

/** Single-file harness assets (command/agent/workflow/rule/output-style). */
export type FileAssetCategory = 'command' | 'agent' | 'workflow' | 'rule' | 'output-style';

export const FILE_ASSET_CATEGORIES: FileAssetCategory[] = [
  'command',
  'agent',
  'workflow',
  'rule',
  'output-style',
];

export interface InstallBody {
  category: 'skill' | 'mcp' | 'plugin' | FileAssetCategory;
  name?: string;
  sourceDir?: string;
  /** Template file (library-relative or absolute) for file assets. */
  sourceFile?: string;
  mcpConfig?: McpServerConfig;
  /** 批量原始 JSON 信封（`mcpServers: { name: config }`）；与 name/mcpConfig 二选一。 */
  mcpServers?: Record<string, McpServerConfig>;
  scope?: AssetScope;
  harness?: AssetAgent;
  /** plugin 类别：无 manifest 包合成最小 plugin.json 用（版本/描述）。 */
  version?: string;
  description?: string;
}

export type AssetScope = 'project' | 'local' | 'user';

/** Mirror of server `install/harness-meta.ts`（安装属性矩阵唯一事实源在服务端）。 */
export type InstallCategory = 'skill' | 'mcp' | FileAssetCategory;

export interface CategoryCapability {
  surfaces: Array<{
    harness: AssetAgent;
    scopes: AssetScope[];
    /** 各 scope 的安装落点显示形（服务端经资产面派生；范围落点提示按此渲染）。 */
    dest?: Partial<Record<AssetScope, string>>;
  }>;
}

/** 某 harness 的 statusline 面；缺席 = 没有 statusline 概念。 */
export interface StatuslineCapability {
  harness: AssetAgent;
  /** `injectable` = 宿主 TUI 能跑 weave 生成的脚本。 */
  tui: 'injectable' | 'none';
  segments: string[];
}

/** 单个 harness 的元数据 descriptor（服务端从 core 表与驱动派生；唯一事实源在服务端）。 */
export interface HarnessDescriptor {
  harness: Harness;
  order: number;
  label: string;
  tooltip: string;
  dotDir: string;
  styleToken: Harness;
  lifecycle: HarnessLifecycle;
  compaction: HarnessCompaction;
  sessionControl: HarnessSessionControl;
}

/** statusline 配置词表（服务端从 harness 派生下发；web 不自带第二份）。 */
export interface StatuslineVocabulary {
  namedColors: StatuslineNamedColor[];
  segmentTokens: Record<string, string[]>;
  segmentDefaultFormat: Record<string, string>;
  contextStyleFormat: Record<string, string>;
  version: string;
}

export interface InstallCapabilities {
  categories: Record<InstallCategory, CategoryCapability>;
  statusline: StatuslineCapability[];
  /** 有配置文件接管面的 harness（服务端由 config 槽派生）。 */
  config: Harness[];
  /** 全部已注册 harness 的元数据 descriptor（按注册顺序）。 */
  harnesses: HarnessDescriptor[];
  /** statusline 块词表/颜色/格式模板与版本号。 */
  statuslineVocabulary: StatuslineVocabulary;
}

/** mirror of harness `McpServerConfig`：stdio（command）| Streamable HTTP（url）。 */
export interface McpStdioConfig {
  command: string;
  args?: string[];
  env?: Record<string, string>;
}
export interface McpHttpConfig {
  url: string;
  type?: string;
  headers?: Record<string, string>;
  bearerTokenEnvVar?: string;
}
export type McpServerConfig = McpStdioConfig | McpHttpConfig;

/** MCP 工具行：模型协议 ToolStateRow，服务端 readMcpRows 装配；本路由的行恒带 detail（服务器配置）。 */
export type McpRow = ToolStateRow<McpServerConfig> & { detail: McpServerConfig };

export interface ProjectFile {
  path: string;
  content: string;
  size: number;
}

/** 市场可装的类别（与 InstallCategory 同族 + plugin 包）。 */
export type InstallationKind =
  | 'skill'
  | 'mcp'
  | 'plugin'
  | FileAssetCategory;

/** 跨项目安装位置行（GET /installations 快照；市场弹层「已装 N 处」的数据面）。 */
export interface InstallationRow {
  kind: InstallationKind;
  name: string;
  /** plugin 行的注册键 `name@market`（有则优先于 name 匹配）。 */
  key?: string;
  /** null = 全局（user 档，无项目可挂）。 */
  projectId: number | null;
  projectName: string | null;
  scope: AssetScope;
  harness: AssetAgent;
}

export const installApi = {
  /** 安装属性矩阵（服务端 install/harness-meta.ts 派生；拖拽/点击禁用共用）。 */
  capabilities: (): Promise<InstallCapabilities> =>
    apiFetch<InstallCapabilities>('/capabilities'),

  // --- install / uninstall ---
  install: (projectId: number, body: InstallBody): Promise<Response> =>
    fetch(`${API_BASE}/projects/${projectId}/install`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  /** 按需安装 daemon 托管的内置 MCP（写项目档，项目 Bearer 由服务端填，不回显）。 */
  installBuiltinMcp: (
    projectId: number,
    name: string,
    harness?: AssetAgent,
  ): Promise<{ ok: boolean }> =>
    apiFetch(`/projects/${projectId}/mcp/builtin`, {
      method: 'POST',
      body: JSON.stringify({ name, harness }),
    }),
  uninstall: (projectId: number, body: InstallBody): Promise<Response> =>
    fetch(`${API_BASE}/projects/${projectId}/uninstall`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),

  // --- file reader / mcp ---
  readFile: (projectId: number, relPath: string): Promise<ProjectFile> =>
    apiFetch<ProjectFile>(
      `/projects/${projectId}/asset-file?path=${encodeURIComponent(relPath)}`,
    ),
  /** Read a machine-level harness file (same allowed roots as readFile). */
  readGlobalFile: (relPath: string): Promise<ProjectFile> =>
    apiFetch<ProjectFile>(`/global-file?path=${encodeURIComponent(relPath)}`),
  /** 每行一个 (harness, scope) 面，enable/effective/installScopes 由服务端算好。 */
  listMcp: (projectId: number): Promise<McpRow[]> =>
    apiFetch<{ rows: McpRow[] }>(`/projects/${projectId}/mcp`).then((r) => r.rows),
  putMcpEnable: (
    projectId: number,
    name: string,
    state: EnableOverride,
    harness?: AssetAgent,
  ): Promise<{ ok: boolean }> =>
    apiFetch<{ ok: boolean }>(`/projects/${projectId}/mcp/enable`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name, state, ...(harness ? { harness } : {}) }),
    }),

  /** 跨项目安装位置快照（按需实时聚合；前端建索引后零额外请求）。 */
  listInstallations: (): Promise<InstallationRow[]> =>
    apiFetch<{ installations: InstallationRow[] }>('/installations').then(
      (r) => r.installations,
    ),

  // --- MCP 跨项目共享（2026-11-16 定案：聚合托管项目实配，市场弹层可见可装）---
  listMcpShared: (): Promise<McpSharedResponse> =>
    apiFetch<McpSharedResponse>('/mcp-shared'),
  mcpTest: (name: string, config: McpServerConfig): Promise<McpTestResult> =>
    apiFetch<McpTestResult>('/mcp-test', {
      method: 'POST',
      body: JSON.stringify({ name, config }),
    }),
};

/** POST /mcp-test 结果：短连接拉 tools/list（不写盘）。 */
export interface McpTestResult {
  ok: boolean;
  toolCount?: number;
  toolNames?: string[];
  durationMs?: number;
  error?: string;
}

/** MCP 共享聚合行（服务端 readMcpRows 扫全部托管项目后按 harness×名去重）。 */
export interface McpSharedRow {
  name: string;
  config: McpServerConfig;
  harness: AssetAgent;
  sourceProjectId: number;
  sourceProjectName: string;
  alsoIn: Array<{ projectId: number; projectName: string }>;
}

export interface McpSharedResponse {
  shared: McpSharedRow[];
  /** harness → 该 harness 的 MCP 全部可装范围（slider 档位禁用判据，随行免二次拉矩阵）。 */
  scopesByHarness: Record<string, AssetScope[]>;
}
