import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { AssetSurface, GlobalFileAssetDir, McpServerConfig } from '../driver.js';
import { FILE_ASSET_SPECS } from '../shared/file-specs.js';

const MCP_FILE = '.mcp.json';
/** Claude Code 的运行时文件（用户级 MCP 住这里，不是 settings.json）。 */
const CLAUDE_JSON = '.claude.json';

/**
 * `~/.claude.json` 解析不了就拒写：那是 Claude Code 自己的运行时文件，里面还有
 * weave 不认识的键，宁可报错也不冒毁掉的风险。
 */
export class ClaudeJsonCorruptError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ClaudeJsonCorruptError';
  }
}

/** 名称会进配置键（不是路径段），但仍拒掉能逃出目录的形状。 */
function assertSafeName(name: string): void {
  if (!name || name.includes('/') || name.includes('\\') || name.includes('..')) {
    throw new Error(`Invalid asset name: "${name}"`);
  }
}

/** 项目 `.mcp.json`：缺失或解析不了 → 空对象（读侧不让坏文件挡住列表）。 */
async function readProjectMcp(file: string): Promise<{ mcpServers?: Record<string, unknown> }> {
  try {
    const parsed = JSON.parse(await readFile(file, 'utf-8')) as { mcpServers?: Record<string, unknown> };
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/** `~/.claude.json` 的整份读（含 MCP 之外的键）；解析不了就抛，坏文件下任何
 * 结论都不可信。 */
export async function readClaudeJson(homedir: string): Promise<Record<string, unknown>> {
  const file = path.join(homedir, CLAUDE_JSON);
  let raw: string;
  try {
    raw = await readFile(file, 'utf-8');
  } catch {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    throw new ClaudeJsonCorruptError(
      `~/.claude.json is not valid JSON — refusing to write: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ClaudeJsonCorruptError('~/.claude.json is not a JSON object — refusing to write');
  }
  return parsed as Record<string, unknown>;
}

/** local 档的 projects 键形：posix 正斜杠 + 保留原大小写（宿主写法，实查样例
 * `'D:/GitRepo/AIWork'`）。 */
function localKey(projectPath: string): string {
  return projectPath.replace(/\\/g, '/');
}

/** `~/.claude.json` → `projects.<键>.mcpServers`（local 档）；缺键容忍。 */
function localServersOf(
  json: Record<string, unknown>,
  projectPath: string,
): unknown {
  const projects = json.projects as Record<string, unknown> | undefined;
  if (!projects || typeof projects !== 'object') return undefined;
  const entry = projects[localKey(projectPath)] as Record<string, unknown> | undefined;
  return entry?.mcpServers;
}

/** 项目 settings.json：缺失/坏 JSON → 空对象（读侧不让坏文件挡住列表）。 */
async function readProjectSettings(projectPath: string): Promise<Record<string, unknown>> {
  try {
    const parsed = JSON.parse(
      await readFile(path.join(projectPath, '.claude', 'settings.json'), 'utf-8'),
    );
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function stringArray(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}

function patchStringArray(s: Record<string, unknown>, key: string, set: Set<string>): void {
  if (set.size === 0) delete s[key];
  else s[key] = [...set].sort();
}

/** 全局文件资产树的白名单（相对 `~/.claude`）与各目录的资产分类。 */
const CLAUDE_GLOBAL_FILE_DIRS: GlobalFileAssetDir[] = [
  { dir: 'commands', category: 'command' },
  { dir: 'agents', category: 'agent' },
  { dir: 'workflows', category: 'workflow' },
  { dir: 'rules', category: 'rule' },
  { dir: 'output-styles', category: 'output-style' },
  { dir: 'hooks', category: 'other' },
  { dir: 'themes', category: 'other' },
  { dir: 'routines', category: 'other' },
  { dir: 'plugins', category: 'plugin' },
];
const CLAUDE_GLOBAL_FILE_FILES = ['CLAUDE.md', 'settings.json', 'settings.local.json'];

/**
 * Claude Code 资产表面（批 4a 迁入）：文件资产目标目录、skills 项目/全局根、
 * 用户级配置路径、路径归属与 watch 观测集——原 `install/file-assets.ts`、
 * `installer.ts`、`global-config.ts`、`watch/` 散落的 Claude 侧知识。
 */
export const CLAUDE_ASSETS: AssetSurface = {
  harness: 'claude',

  targetDir(category, scope, projectPath, homedir) {
    const dirs = FILE_ASSET_SPECS[category].dirs.claude;
    if (scope === 'user') {
      if (!dirs?.user) {
        throw new Error(`"${category}" is project-scoped only (no user-level directory)`);
      }
      return path.join(homedir, ...dirs.user.split('/'));
    }
    if (!dirs?.project) {
      throw new Error(`"${category}" has no Claude project surface`);
    }
    return path.join(projectPath, ...dirs.project.split('/'));
  },

  projectSkillsRoots: () => ['.claude/skills'],

  globalSkillsRoots: (homedir) => [path.join(homedir, ...'.claude/skills'.split('/'))],

  globalFileAssetDirs: () => CLAUDE_GLOBAL_FILE_DIRS.map((d) => ({ ...d })),

  globalFileAssetFiles: () => [...CLAUDE_GLOBAL_FILE_FILES],

  userConfigFile: (homedir) => path.join(homedir, '.claude', 'settings.json'),

  mcpScopes: () => ['project', 'local', 'user'],

  // 项目 = 根级 .mcp.json；local = ~/.claude.json 的 projects 段（宿主 `claude
  // mcp add` 默认落点）；user = 同文件顶层 mcpServers。
  mcpDest: (scope, homedir) =>
    scope === 'project' ? '.mcp.json' : path.join(homedir, '.claude.json'),

  pluginCacheDir: (homedir) => path.join(homedir, '.claude', 'plugins', 'cache'),

  async mcpRead(scope, projectPath, homedir) {
    if (scope === 'project') {
      const json = await readProjectMcp(path.join(projectPath, MCP_FILE));
      return (json.mcpServers ?? {}) as Record<string, McpServerConfig>;
    }
    const json = await readClaudeJson(homedir);
    const servers =
      scope === 'local'
        ? localServersOf(json, projectPath)
        : json.mcpServers;
    if (!servers || typeof servers !== 'object' || Array.isArray(servers)) return {};
    return servers as Record<string, McpServerConfig>;
  },

  async mcpWrite(scope, projectPath, homedir, name, config) {
    assertSafeName(name);
    if (scope === 'project') {
      const file = path.join(projectPath, MCP_FILE);
      const json = await readProjectMcp(file);
      json.mcpServers = { ...(json.mcpServers ?? {}), [name]: config };
      await writeFile(file, `${JSON.stringify(json, null, 2)}\n`, 'utf-8');
      return;
    }
    const json = await readClaudeJson(homedir);
    if (scope === 'local') {
      const projects = ((json.projects ?? {}) as Record<string, unknown>);
      const entry = ((projects[localKey(projectPath)] ?? {}) as Record<string, unknown>);
      const servers = ((entry.mcpServers ?? {}) as Record<string, McpServerConfig>);
      servers[name] = config;
      entry.mcpServers = servers;
      projects[localKey(projectPath)] = entry;
      json.projects = projects;
    } else {
      json.mcpServers = { ...((json.mcpServers as Record<string, unknown>) ?? {}), [name]: config };
    }
    await writeFile(path.join(homedir, CLAUDE_JSON), `${JSON.stringify(json, null, 2)}\n`, 'utf-8');
  },

  async mcpRemove(scope, projectPath, homedir, name) {
    assertSafeName(name);
    if (scope === 'project') {
      const file = path.join(projectPath, MCP_FILE);
      const json = await readProjectMcp(file);
      const servers = (json.mcpServers ?? {}) as Record<string, unknown>;
      if (!(name in servers)) return false;
      delete servers[name];
      json.mcpServers = servers;
      await writeFile(file, `${JSON.stringify(json, null, 2)}\n`, 'utf-8');
      return true;
    }
    const json = await readClaudeJson(homedir);
    const servers = (
      scope === 'local'
        ? localServersOf(json, projectPath)
        : json.mcpServers
    ) as Record<string, unknown> | undefined;
    if (!servers || !(name in servers)) return false;
    delete servers[name];
    if (scope === 'local') {
      const key = localKey(projectPath);
      const projects = ((json.projects ?? {}) as Record<string, unknown>);
      const entry = ((projects[key] ?? {}) as Record<string, unknown>);
      entry.mcpServers = servers;
      projects[key] = entry;
      json.projects = projects;
    } else {
      json.mcpServers = servers;
    }
    await writeFile(path.join(homedir, CLAUDE_JSON), `${JSON.stringify(json, null, 2)}\n`, 'utf-8');
    return true;
  },

  mcpEnableScopes() {
    return ['project'];
  },

  // MCP 启停覆写三键族（claude settings.json 文法，自 server settings-mcp 迁入）：
  // enableAllProjectMcpServers + enabled/disabledMcpjsonServers。
  async mcpEnableRead(projectPath) {
    const s = await readProjectSettings(projectPath);
    const enabled = stringArray(s['enabledMcpjsonServers']);
    const disabled = stringArray(s['disabledMcpjsonServers']);
    const overrides: Record<string, 'enabled' | 'disabled' | 'default'> = {};
    for (const n of enabled) overrides[n] = 'enabled';
    for (const n of disabled) overrides[n] = 'disabled';
    return { overrides, enableAll: s['enableAllProjectMcpServers'] === true };
  },

  async mcpEnableWrite(projectPath, name, state) {
    const s = await readProjectSettings(projectPath);
    const enabled = new Set(stringArray(s['enabledMcpjsonServers']));
    const disabled = new Set(stringArray(s['disabledMcpjsonServers']));
    enabled.delete(name);
    disabled.delete(name);
    if (state === 'enabled') enabled.add(name);
    else if (state === 'disabled') disabled.add(name);
    // 'default' → present in neither array
    patchStringArray(s, 'enabledMcpjsonServers', enabled);
    patchStringArray(s, 'disabledMcpjsonServers', disabled);
    const file = path.join(projectPath, '.claude', 'settings.json');
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, `${JSON.stringify(s, null, 2)}\n`, 'utf-8');
  },

  classify(relPath) {
    if (relPath === '.claude' || relPath.startsWith('.claude/')) return true;
    if (relPath === '.mcp.json') return true;
    return relPath.slice(relPath.lastIndexOf('/') + 1) === 'CLAUDE.md';
  },

  ignore(relPath) {
    if (relPath === '.claude' || relPath.startsWith('.claude/')) {
      // 会话历史、缓存与 worktree 子树不是资产：observing them means chokidar
      // opens one fs.watch per directory — a repo with worktrees carried 1185
      // dirs / 18k files and pinned the daemon's event loop.
      return (
        relPath === '.claude/projects' ||
        relPath.startsWith('.claude/projects/') ||
        relPath === '.claude/cache' ||
        relPath.startsWith('.claude/cache/') ||
        relPath === '.claude/worktrees' ||
        relPath.startsWith('.claude/worktrees/')
      );
    }
    // 本面其余观测项：根级 .mcp.json 与根级 CLAUDE.md（其余路径皆不在观测集）。
    return relPath !== '.mcp.json' && relPath !== 'CLAUDE.md';
  },
};
