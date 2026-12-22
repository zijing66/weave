import path from 'node:path';
import {
  HARNESS_DIRS,
  HARNESS_KEYS,
  INSTRUCTION_FILES,
  type Harness,
} from '@weavecode/core';
import type { AssetCategory } from './types.js';
import { assetSurfaces, configSurfaces, pluginSurfaces, statuslineSurfaces } from '../surfaces.js';
import { FILE_ASSET_CATEGORIES, FILE_ASSET_SPECS } from '../install/file-assets.js';

const PROJECT_SENTINEL = '/__weave_project__';
const HOME_SENTINEL = '/__weave_home__';
/** weave 自身的插件源目录（harness 中立）。 */
const WEAVE_PLUGIN_DIR = '.weave/plugins';

function projectRel(abs: string): string | undefined {
  const norm = normalizeRelPath(abs);
  const prefix = `${normalizeRelPath(PROJECT_SENTINEL)}/`;
  return norm.startsWith(prefix) ? norm.slice(prefix.length) : undefined;
}

interface ClassifyRules {
  mcpFiles: Set<string>;
  skillRoots: string[];
  settingsFiles: Set<string>;
  helperDirs: string[];
  dirCategories: Array<{ dir: string; category: AssetCategory }>;
  pluginDirs: string[];
  instructionFiles: Set<string>;
}

let cachedRules: ClassifyRules | null = null;

/** 分类规则表：全部从 core 表与能力面派生（不写 harness 名或目录字面量）。 */
function rules(): ClassifyRules {
  if (cachedRules) return cachedRules;
  const mcpFiles = new Set<string>();
  const skillRoots = new Set<string>();
  for (const surface of assetSurfaces()) {
    const dest = surface.mcpDest('project', HOME_SENTINEL);
    if (dest && !path.isAbsolute(dest)) mcpFiles.add(normalizeRelPath(dest));
    for (const root of surface.projectSkillsRoots()) skillRoots.add(root);
  }
  const settingsFiles = new Set<string>();
  for (const { surface } of configSurfaces()) {
    const ctx = { projectPath: PROJECT_SENTINEL, homedir: HOME_SENTINEL };
    for (const spec of surface.files(ctx)) {
      const rel = projectRel(spec.path(ctx));
      if (rel) settingsFiles.add(rel);
    }
  }
  const helperDirs = new Set<string>();
  for (const { surface } of statuslineSurfaces()) {
    helperDirs.add(path.posix.dirname(surface.scriptRelPath));
  }
  const dirCategories = new Map<string, AssetCategory>();
  for (const category of FILE_ASSET_CATEGORIES) {
    const dirs = FILE_ASSET_SPECS[category].dirs;
    for (const h of HARNESS_KEYS) {
      if (dirs[h]?.project) dirCategories.set(dirs[h].project, category);
      if (dirs[h]?.user) dirCategories.set(dirs[h].user, category);
    }
  }
  for (const surface of assetSurfaces()) {
    const prefix = HARNESS_DIRS[surface.harness].userDir;
    for (const d of surface.globalFileAssetDirs?.() ?? []) {
      dirCategories.set(`${prefix}/${d.dir}`, d.category);
    }
  }
  const pluginDirs = new Set<string>([WEAVE_PLUGIN_DIR]);
  for (const { surface } of pluginSurfaces()) {
    const rel = projectRel(surface.projectPluginDir(PROJECT_SENTINEL));
    if (rel) pluginDirs.add(rel);
  }
  cachedRules = {
    mcpFiles,
    skillRoots: [...skillRoots],
    settingsFiles,
    helperDirs: [...helperDirs],
    dirCategories: [...dirCategories].map(([dir, category]) => ({ dir, category })),
    pluginDirs: [...pluginDirs],
    instructionFiles: new Set(INSTRUCTION_FILES),
  };
  return cachedRules;
}

/**
 * Classify a project-relative path into an asset category.
 *
 * @param relPath - path relative to the project root, any separators
 * (e.g. ".claude/skills/foo/SKILL.md", ".mcp.json", "AGENTS.md").
 */
export function classifyAsset(relPath: string): AssetCategory {
  const p = normalizeRelPath(relPath);
  const r = rules();
  if (r.skillRoots.some((root) => p.startsWith(`${root}/`))) return 'skill';
  // 先认 settings：Codex 的 config.toml 同时是配置档与项目 MCP 落点，
  // 归 settings（与旧硬编码判据一致）。
  if (r.settingsFiles.has(p)) return 'settings';
  if (r.mcpFiles.has(p)) return 'mcp';
  for (const { dir, category } of r.dirCategories) {
    if (p.startsWith(`${dir}/`)) return category;
  }
  if (r.helperDirs.some((dir) => p.startsWith(`${dir}/`))) return 'helper';
  if (r.pluginDirs.some((dir) => p.startsWith(`${dir}/`))) return 'plugin';
  // Instruction files may live at any depth (nested CLAUDE.md / AGENTS.md),
  // not just the project root. Directory prefixes above win first, so a
  // CLAUDE.md inside a skill or command folder stays part of that folder.
  const base = p.slice(p.lastIndexOf('/') + 1);
  if (r.instructionFiles.has(base)) return 'instructions';
  return 'other';
}

/**
 * Which coding agent a project-relative path belongs to: 遍历全部已注册表面
 * 找首个认领者（各面认领集互斥）；无人认领（weave 中立路径如 `.weave/plugins`
 * 或未观测路径）= null。
 */
export function classifyAgent(relPath: string): Harness | null {
  const p = normalizeRelPath(relPath);
  const owner = assetSurfaces().find((s) => s.classify(p));
  return owner?.harness ?? null;
}

/**
 * Normalize a path to posix separators, stripping leading `./` and `/`.
 * chokidar may report backslash separators on Windows; cache keys must be
 * separator-stable.
 */
export function normalizeRelPath(relPath: string): string {
  let p = relPath.replace(/\\/g, '/');
  while (p.startsWith('./')) p = p.slice(2);
  while (p.startsWith('/')) p = p.slice(1);
  return p;
}
