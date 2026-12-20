import path from 'node:path';
import type { AssetSurface } from '../driver.js';
import { FILE_ASSET_SPECS } from '../shared/file-specs.js';
import {
  codexConfigFile,
  codexProjectConfigFile,
  readCodexMcpServers,
  removeCodexMcpServer,
  writeCodexMcpServer,
} from './mcp.js';

/**
 * Codex 资产表面（skill 项目/用户面、文件资产仅 user 面、MCP 项目/用户面）：
 * 落点表（FILE_ASSET_SPECS.dirs.codex）目标目录、skills 项目/全局根（current + legacy 两根）、
 * config.toml 路径、路径归属与 watch 观测集。
 */
function codexMcpFile(scope: string, projectPath: string, homedir: string): string {
  if (scope === 'project') return codexProjectConfigFile(projectPath);
  if (scope === 'user') return codexConfigFile(homedir);
  throw new Error(`Codex MCP has no ${scope} scope`);
}

export const CODEX_ASSETS: AssetSurface = {
  harness: 'codex',

  targetDir(category, scope, _projectPath, homedir) {
    // Codex 无项目级文件资产表面（skills-only），project 恒抛错——_projectPath 仅占位。
    const dirs = FILE_ASSET_SPECS[category].dirs.codex;
    if (scope !== 'user' || !dirs?.user) {
      throw new Error(
        `"${category}" has no Codex ${scope === 'user' ? 'user' : 'project'} surface`,
      );
    }
    return path.join(homedir, ...dirs.user.split('/'));
  },

  projectSkillsRoots: () => [
    // weave 的安装落点
    '.codex/skills',
    // 生态共用根（vercel-labs/skills 等工具的规范落点）：Codex 0.162 实测两处都读
    '.agents/skills',
  ],

  globalSkillsRoots: (homedir) => [
    // current location — the one installs target（codex-rs host_roots.rs 先读）
    path.join(homedir, ...'.agents/skills'.split('/')),
    // deprecated legacy root — read but never written
    path.join(homedir, ...'.codex/skills'.split('/')),
  ],

  globalFileAssetDirs: () => [{ dir: 'prompts', category: 'command' }],

  globalFileAssetFiles: () => ['config.toml', 'AGENTS.md'],

  userConfigFile: (homedir) => codexConfigFile(homedir),

  mcpScopes: () => ['project', 'user'],

  mcpDest: (scope, homedir) =>
    scope === 'project'
      ? '.codex/config.toml'
      : scope === 'user'
        ? codexConfigFile(homedir)
        : undefined,

  pluginCacheDir: (homedir) => path.join(homedir, '.codex', 'plugins', 'cache'),

  async mcpRead(scope, projectPath, homedir) {
    const file = codexMcpFile(scope, projectPath, homedir);
    return readCodexMcpServers(file);
  },

  async mcpWrite(scope, projectPath, homedir, name, config) {
    await writeCodexMcpServer(name, config, codexMcpFile(scope, projectPath, homedir));
  },

  async mcpRemove(scope, projectPath, homedir, name) {
    return removeCodexMcpServer(name, codexMcpFile(scope, projectPath, homedir));
  },

  classify(relPath) {
    if (relPath === '.codex' || relPath.startsWith('.codex/')) return true;
    // 生态共用 skills 根（Codex 读它）归 Codex 面。
    if (relPath === '.agents' || relPath.startsWith('.agents/')) return true;
    // AGENTS.md 是 Codex/agents 指令面，任意深度皆归 Codex。
    return relPath.slice(relPath.lastIndexOf('/') + 1) === 'AGENTS.md';
  },

  ignore(relPath) {
    // 观测集 = `.codex/` 子树 + `.agents/`（共用 skills 根）+ 根级 AGENTS.md。
    return !(
      relPath === '.codex' ||
      relPath.startsWith('.codex/') ||
      relPath === '.agents' ||
      relPath.startsWith('.agents/') ||
      relPath === 'AGENTS.md'
    );
  },
};
