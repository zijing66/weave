import path from 'node:path';
import type { AssetSurface } from '../driver.js';
import type { FileAssetCategory } from '../shared/file-specs.js';
import { agyHome } from './home.js';

/**
 * Antigravity 资产表面（槽位义务补建，2026-12-07）：agy 有 skill 落点
 * （commands 槽三源扫描实证——项目 `.agents/skills` + 用户 `~/.gemini/antigravity-cli/skills`，
 * `builtin/skills` 是出厂只读根不入安装目标）⇒ assets 槽必须存在；此前面缺席使
 * toolkit 清单对 targets 含 antigravity 的包直接 400。
 * 单文件资产（commands/agents/rules…）agy 无此概念——skill 即命令面，恒抛错。
 * MCP 面未探明（v1 无面）：mcpScopes 空。
 */
export const ANTIGRAVITY_ASSETS: AssetSurface = {
  harness: 'antigravity',

  targetDir(category: FileAssetCategory, scope) {
    throw new Error(`"${category}" has no Antigravity ${scope} surface`);
  },

  projectSkillsRoots: () => ['.agents/skills'],

  globalSkillsRoots: (homedir) => [path.join(agyHome(homedir), 'skills')],

  userConfigFile: (homedir) => path.join(agyHome(homedir), 'settings.json'),

  mcpScopes: () => [],

  mcpDest: () => undefined,

  async mcpRead() {
    return {};
  },

  async mcpWrite(scope) {
    throw new Error(`Antigravity has no ${scope} MCP surface`);
  },

  async mcpRemove(scope) {
    throw new Error(`Antigravity has no ${scope} MCP surface`);
  },

  classify(relPath) {
    return relPath === '.agents' || relPath.startsWith('.agents/');
  },

  // 观测集 = `.agents/` 子树（与 codex 共用根，两面任一观测即保留——行为不变）。
  ignore(relPath) {
    return !(relPath === '.agents' || relPath.startsWith('.agents/'));
  },
};
