import { homedir } from 'node:os';
import type { ToolScope, ToolStateRow } from '@weavecode/core';
import type { McpServerConfig } from './installer.js';
import {
  readMcpEnableMap,
  mcpOverrideOf,
  resolveMcpEffective,
  type McpEnableMap,
} from './settings-mcp.js';
import { assetSurfaces } from '../surfaces.js';
import { BUILTIN_MCP_SERVERS } from './builtin-mcp.js';

export type McpToolRow = ToolStateRow<McpServerConfig>;

/**
 * MCP 工具行装配（工具对象模型首个产消方）：每个 surface 按自己的 `mcpScopes()`
 * 读出服务器映射、展平成 harness × scope 状态行——表示法（项目 `.mcp.json` /
 * `~/.claude.json` / `~/.codex/config.toml`）只活在各自的 `AssetSurface.mcpRead`
 * 里，本函数不认识任何一种。启停覆写与生效态由服务端解析（词表桥在 settings-mcp）。
 * 行行携带 installScopes——web 的视图选择与安装控制不依赖能力表二次拉取。
 */
export async function readMcpRows(projectPath: string): Promise<McpToolRow[]> {
  const rows: McpToolRow[] = [];
  for (const surface of assetSurfaces()) {
    const scopes = surface.mcpScopes();
    // 启停覆盖面归 surface 声明（mcpEnableScopes；缺省 = 装了即生效）。
    const enableScopes = surface.mcpEnableScopes?.() ?? [];
    const enableMap: McpEnableMap | null =
      enableScopes.length > 0 ? await readMcpEnableMap(projectPath, surface.harness) : null;
    for (const scope of scopes) {
      const enable: McpEnableMap | null =
        enableMap && enableScopes.includes(scope) ? enableMap : null;
      const servers = await surface.mcpRead(scope, projectPath, homedir()).catch(() => ({}));
      for (const [name, config] of Object.entries(servers)) {
        rows.push({
          key: name,
          category: 'mcp',
          harness: surface.harness,
          scope,
          installScopes: scopes as readonly ToolScope[],
          enable: enable ? mcpOverrideOf(enable, name) : null,
          effective: enable ? resolveMcpEffective(enable, name) : true,
          detail: config,
        });
      }
    }
  }
  // weave 自带目录（daemon 托管的 HTTP MCP）：**不补「未安装」占位行**——
  // user 档安装入口已退役（E4），全集由 provisionRole/scaffoldCoordinator 写进
  // 内建仓库项目档；只有真实存在的配置才成行（存量已装 user 档的行带 builtin
  // 标记，web 据此给一次性迁移提示）。
  for (const row of rows) {
    if (row.scope === 'user' && BUILTIN_MCP_SERVERS.some((b) => b.name === row.key)) {
      row.builtin = true;
    }
  }
  return rows;
}
