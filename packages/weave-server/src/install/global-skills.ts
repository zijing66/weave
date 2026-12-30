import { access, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { isHarness, type Harness } from '@weavecode/core';
import { installForm, linkOrCopy, removeInstalled, type InstallLinkMode } from '@weavecode/harness';
import type { AssetSurface, PluginSurface } from '@weavecode/harness';
import { AssetNotFoundError } from './installer.js';
import { FileTooLargeError, MAX_BYTES, type ProjectFile } from './reader.js';
import type { AssetEntry } from '../watch/types.js';
import {
  assetSurfaceFor,
  assetSurfaces,
  harnessDisplayName,
  pluginStateSurfaces,
  pluginSurfaces,
} from '../surfaces.js';
import { isDirectoryFollow } from './global-config.js';
import { skillDescriptionOf } from './skill-desc.js';

/**
 * Global (user-scope) skill assets: personal skill roots and installed plugin
 * packs, grouped for the dashboard. Every source is enumerated through the
 * harness surfaces (`globalSkillsRoots` / `installedPacks` / `pluginState`).
 */

/** Where a global skill came from — used as the grouping key in the UI. */
export type GlobalSkillSource = `${Harness}-personal` | `${Harness}-plugin`;

/** A single resolved skill directory. `dir` is absolute (may be a symlink). */
export interface GlobalSkillEntry {
  name: string;
  dir: string;
  /** 装面形态：`link` = 链接（全局位置无副本）、`copy` = 链接不可用时的回退复制。
   * 读侧 lstat 判定，不落状态——用户手动改过、包升级后重铺过，状态都会失真。 */
  form: InstallLinkMode;
  /** SKILL.md frontmatter description（缺/坏 → 缺位）。 */
  description?: string;
}

/** A labelled group of skills sharing a source. Plugin groups carry enable
 * state (per-plugin, keyed `plugin@marketplace`); personal groups do not. */
export interface GlobalSkillGroup {
  harness: Harness;
  source: GlobalSkillSource;
  label: string;
  skills: GlobalSkillEntry[];
  /** `plugin@marketplace` for plugin groups; undefined for personal groups. */
  pluginKey?: string;
  /** 所属市场 = 插件的 namespace（`pluginKey` 的 `@` 后半段，经 harness 面拆解）。
   *  前端按它做一级折叠块，**不得自己 split `@`**。个人组无此字段。 */
  namespace?: string;
  /** Enable state for plugin groups (undefined → not applicable). */
  enabled?: boolean;
  /** 插件包描述（包清单 plugin.json / weave-plugin.json；个人组无）。 */
  description?: string;
}

/** 来源串归属的 harness（`<harness>-personal` / `<harness>-plugin`）；非法 → null。 */
export function skillSourceHarness(source: string): Harness | null {
  const suffix = source.endsWith('-personal')
    ? '-personal'
    : source.endsWith('-plugin')
      ? '-plugin'
      : null;
  if (!suffix) return null;
  const harness = source.slice(0, -suffix.length);
  return isHarness(harness) ? harness : null;
}

/** List skill directory names under a harness's global skills root (follows symlinks). */
export async function readGlobalSkills(harness: Harness): Promise<string[]> {
  const dir = assetSurfaceFor(harness).globalSkillsRoots(homedir())[0];
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    const names: string[] = [];
    for (const e of entries) {
      if (!e.isDirectory() && !e.isSymbolicLink()) continue;
      // symlink may point at a file; confirm the target is a directory
      if (await isDirectoryFollow(path.join(dir, e.name))) names.push(e.name);
    }
    return names.sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

/** Install a skill directory to the harness's global skills root.
 * symlink 优先（指向市场/原目录），EPERM 等回退复制（install-link 单点）。 */
export async function installGlobalSkill(
  sourceDir: string,
  name: string,
  harness: Harness,
): Promise<string> {
  const root = assetSurfaceFor(harness).globalSkillsRoots(homedir())[0];
  const target = path.join(root, name);
  if (await pathExists(target)) {
    throw new Error(`Global ${harness} skill "${name}" already exists`);
  }
  await linkOrCopy(sourceDir, target);
  return target;
}

/** Remove a global skill directory from the harness's skills root.
 * 先 lstat——链接只删链接（防删穿市场源），复制体才递归删。 */
export async function uninstallGlobalSkill(name: string, harness: Harness): Promise<void> {
  const root = assetSurfaceFor(harness).globalSkillsRoots(homedir())[0];
  await removeInstalled(path.join(root, name));
}

/** List immediate sub-directories of `dir` that are directories (symlinks
 * followed). Hidden names (starting with `.`) are skipped. */
async function listSkillSubdirs(dir: string): Promise<GlobalSkillEntry[]> {
  if (!(await isDirectoryFollow(dir))) return [];
  let entries: import('node:fs').Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: GlobalSkillEntry[] = [];
  for (const e of entries) {
    if (e.name.startsWith('.')) continue;
    if (!e.isDirectory() && !e.isSymbolicLink()) continue;
    const full = path.join(dir, e.name);
    if (!(await isDirectoryFollow(full))) continue;
    const form = await installForm(full);
    if (form === 'absent') continue; // 竞态：刚还在、这会儿没了 → 不列出来
    const description = await skillDescriptionOf(full);
    out.push({ name: e.name, dir: full, form, ...(description ? { description } : {}) });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** Personal skills of one harness: all its global roots are read (current
 * location first, deprecated legacy roots after), name collision → current wins. */
async function readPersonalGroup(surface: AssetSurface): Promise<GlobalSkillGroup> {
  const byName = new Map<string, GlobalSkillEntry>();
  for (const root of surface.globalSkillsRoots(homedir())) {
    for (const skill of await listSkillSubdirs(root)) {
      if (!byName.has(skill.name)) byName.set(skill.name, skill);
    }
  }
  const skills = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
  return {
    harness: surface.harness,
    source: `${surface.harness}-personal`,
    label: `${harnessDisplayName(surface.harness)} · 个人`,
    skills,
  };
}

/** Skills shipped by installed plugin packs of one harness, decorated with
 * their enable state (read from the host config). */
async function readPluginGroups(
  harness: Harness,
  surface: PluginSurface,
  enabled: Record<string, boolean> | undefined,
): Promise<GlobalSkillGroup[]> {
  const packs = (await surface.installedPacks?.()) ?? [];
  const groups: GlobalSkillGroup[] = [];
  for (const pack of packs) {
    const skills = await listSkillSubdirs(path.join(pack.installPath, 'skills'));
    groups.push({
      harness,
      source: `${harness}-plugin`,
      label: pack.name,
      namespace: pack.market,
      skills,
      pluginKey: pack.pluginKey,
      ...(enabled ? { enabled: enabled[pack.pluginKey] ?? false } : {}),
      ...(pack.description ? { description: pack.description } : {}),
    });
  }
  return groups.sort((a, b) => a.label.localeCompare(b.label));
}

/**
 * Aggregate every global skill source into ordered groups (per harness:
 * personal, then plugin packs). Plugin groups are decorated with their enable
 * state. Empty personal groups are kept so the UI can show "none installed".
 */
export async function readGlobalSkillGroups(): Promise<GlobalSkillGroup[]> {
  const enabledByHarness = new Map<Harness, Record<string, boolean>>();
  await Promise.all(
    pluginStateSurfaces().map(async ({ harness, state }) => {
      enabledByHarness.set(harness, await state.readGlobalEnabled());
    }),
  );
  const pluginByHarness = new Map<Harness, PluginSurface>();
  for (const { harness, surface } of pluginSurfaces()) pluginByHarness.set(harness, surface);
  const groups: GlobalSkillGroup[] = [];
  for (const surface of assetSurfaces()) {
    groups.push(await readPersonalGroup(surface));
    const pluginSurface = pluginByHarness.get(surface.harness);
    if (pluginSurface) {
      groups.push(
        ...(await readPluginGroups(
          surface.harness,
          pluginSurface,
          enabledByHarness.get(surface.harness),
        )),
      );
    }
  }
  return groups;
}

/** Resolve a single global skill's directory by source + name (+ pluginKey for
 * plugins). Targeted lookup — does not re-read every group. Returns null when
 * the skill (or its enclosing plugin install) is not found. */
export async function resolveGlobalSkillDir(
  source: GlobalSkillSource,
  name: string,
  pluginKey?: string,
): Promise<string | null> {
  const harness = skillSourceHarness(source);
  if (!harness) return null;
  if (source.endsWith('-personal')) {
    for (const root of assetSurfaceFor(harness).globalSkillsRoots(homedir())) {
      const dir = path.join(root, name);
      if (await isDirectoryFollow(dir)) return dir;
    }
    return null;
  }
  if (!pluginKey) return null;
  const surface = pluginSurfaces().find((p) => p.harness === harness)?.surface;
  if (!surface?.installedPacks) return null;
  const pack = (await surface.installedPacks()).find((p) => p.pluginKey === pluginKey);
  if (!pack) return null;
  const dir = path.join(pack.installPath, 'skills', name);
  return (await isDirectoryFollow(dir)) ? dir : null;
}

/** Recursively list files inside a global skill directory (symlinks followed),
 * with paths relative to the skill dir (posix separators). Hidden entries are
 * skipped. `harness` is the owning harness of the skill. */
export async function listGlobalSkillFiles(
  dir: string,
  harness: Harness,
): Promise<AssetEntry[]> {
  const out: AssetEntry[] = [];
  const walk = async (cur: string, rel: string) => {
    let entries: import('node:fs').Dirent[];
    try {
      entries = await readdir(cur, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      const childAbs = path.join(cur, e.name);
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      // Follow symlinks: a link to a directory must be descended into.
      if ((e.isDirectory() || e.isSymbolicLink()) && (await isDirectoryFollow(childAbs))) {
        await walk(childAbs, childRel);
      } else if (e.isFile() || e.isSymbolicLink()) {
        try {
          const s = await stat(childAbs);
          if (s.isFile()) {
            out.push({ absPath: childAbs, relPath: childRel, category: 'skill', harness, mtimeMs: s.mtimeMs });
          }
        } catch {
          // vanished between readdir and stat — skip
        }
      }
    }
  };
  await walk(dir, '');
  return out.sort((a, b) => a.relPath.localeCompare(b.relPath));
}

/** Resolve a file inside a global skill directory with symlink containment. */
export async function resolveGlobalSkillFile(
  dir: string,
  relPath: string,
): Promise<{ abs: string; size: number }> {
  const posix = path.normalize(relPath).replace(/\\/g, '/');
  if (path.isAbsolute(relPath)) {
    throw new AssetNotFoundError(`Absolute paths are not allowed: "${relPath}"`);
  }
  if (posix.split('/').some((seg) => seg === '..')) {
    throw new AssetNotFoundError(`Path traversal is not allowed: "${relPath}"`);
  }
  const abs = path.join(dir, posix);
  let s;
  try {
    s = await stat(abs);
  } catch {
    throw new AssetNotFoundError(`File not found: "${relPath}"`);
  }
  if (!s.isFile()) {
    throw new AssetNotFoundError(`Not a file: "${relPath}"`);
  }
  let dirReal = dir;
  let absReal = abs;
  try {
    [dirReal, absReal] = await Promise.all([realpath(dir), realpath(abs)]);
  } catch {
    throw new AssetNotFoundError(`File not found: "${relPath}"`);
  }
  const root = dirReal.endsWith(path.sep) ? dirReal : dirReal + path.sep;
  if (absReal !== dirReal && !absReal.startsWith(root)) {
    throw new AssetNotFoundError(`Resolved path escapes the skill directory: "${relPath}"`);
  }
  return { abs, size: s.size };
}

/** Read a text file inside a global skill directory, following symlinks. The
 * `relPath` is relative to `dir`; absolute paths and `..` segments are rejected,
 * and the resolved real path must stay within the (possibly symlinked) skill
 * dir — so a symlinked file pointing outside the skill is refused. */
export async function readGlobalSkillFile(dir: string, relPath: string): Promise<ProjectFile> {
  const { abs, size } = await resolveGlobalSkillFile(dir, relPath);
  if (size > MAX_BYTES) {
    throw new FileTooLargeError(`File exceeds ${MAX_BYTES} bytes: "${relPath}"`);
  }
  const content = await readFile(abs, 'utf-8');
  return { content, size };
}
