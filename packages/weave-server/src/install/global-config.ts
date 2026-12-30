import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import type { Harness } from '@weavecode/core';
import { readClaudeJson } from '@weavecode/harness';
import type { McpServerConfig } from './installer.js';
import { AssetNotFoundError } from './installer.js';
import { FileTooLargeError, MAX_BYTES, type ProjectFile } from './reader.js';
import type { AssetEntry } from '../watch/types.js';
import { assetSurfaceFor, assetSurfaces, pluginStateFor, pluginSurfaces } from '../surfaces.js';

/**
 * Global (user-scope) harness configuration.
 *
 * `~/.claude.json` is Claude Code's runtime file: it holds user-level MCP
 * servers among many other keys. weave treats it as read-modify-write and MUST
 * preserve every top-level key it does not own. A file that fails to parse is
 * never written (we refuse rather than risk corrupting it).
 *
 * 全局技能聚合与文件浏览在 `global-skills.ts`；这里只管用户级配置与插件安装记录。
 */

/** `~/.claude.json` 解析不了就拒写（实现在 harness 的 claude 资产面）。 */
export { ClaudeJsonCorruptError } from '@weavecode/harness';

/** Read + parse ~/.claude.json. Missing file → {}. Unparseable → corrupt error. */
export function readGlobalClaudeJson(): Promise<Record<string, unknown>> {
  return readClaudeJson(homedir());
}

/** Read user-level MCP servers for a harness (empty if absent). */
export async function readGlobalMcpServers(
  harness: Harness,
): Promise<Record<string, McpServerConfig>> {
  return assetSurfaceFor(harness).mcpRead('user', '', homedir());
}

/** Add or replace a user-level MCP server (preserves every other key). */
export async function writeGlobalMcpServer(
  harness: Harness,
  name: string,
  config: McpServerConfig,
): Promise<void> {
  // user 档不读 projectPath（字符串只是形参占位）。
  await assetSurfaceFor(harness).mcpWrite('user', '', homedir(), name, config);
}

/** Remove a user-level MCP server (no-op if absent). */
export async function removeGlobalMcpServer(harness: Harness, name: string): Promise<void> {
  await assetSurfaceFor(harness).mcpRemove('user', '', homedir(), name);
}

/** Personal skill roots that may contain symlinks to dev repos — the roots the
 * watch service observes so edits to a symlinked skill's original files flow
 * through SSE. Plugin caches are versioned/static and intentionally excluded.
 * 带归属版：根来自各 harness 的 AssetSurface，归属即 surface 自身——watch 侧
 * 据此定 harness，不写路径段白名单。 */
export function globalPersonalSkillRootsOwned(): Array<{ harness: Harness; root: string }> {
  return assetSurfaces().flatMap((s) =>
    s.globalSkillsRoots(homedir()).map((root) => ({ harness: s.harness, root })),
  );
}

/** 与 `globalPersonalSkillRootsOwned` 同源的纯根列表（顺序不变）。 */
export function globalPersonalSkillRoots(): string[] {
  return globalPersonalSkillRootsOwned().map((r) => r.root);
}

/** True if `p` is a directory, following symlinks (so symlinked skill dirs
 * under ~/.claude/skills/ are counted, which `Dirent.isDirectory()` alone
 * would miss because it reports the link type, not the target). */
export async function isDirectoryFollow(p: string): Promise<boolean> {
  try {
    return (await stat(p)).isDirectory();
  } catch {
    return false;
  }
}

/** 已装插件包的安装目录 → 所属市场 namespace（全局文件树给每个文件打仓库
 *  标记用）。枚举归各 harness 的 plugins 槽（`installedPacks`），不在这里猜
 *  缓存目录的形状——装了哪些版本、装在哪儿都随宿主记录走。 */
export async function installedPluginNamespaces(
  home: string = homedir(),
): Promise<Array<{ dir: string; namespace: string }>> {
  const out: Array<{ dir: string; namespace: string }> = [];
  for (const { surface } of pluginSurfaces()) {
    for (const pack of (await surface.installedPacks?.(home)) ?? []) {
      out.push({ dir: pack.installPath, namespace: pack.market });
    }
  }
  return out;
}

// --- plugin enable state (经 pluginState 槽) ---

/** Read global plugin enable map for a harness (empty if absent). */
export async function readPluginEnabled(harness: Harness): Promise<Record<string, boolean>> {
  return pluginStateFor(harness).readGlobalEnabled();
}

/** Set global plugin enable state for a harness (preserves other keys). */
export async function writePluginEnabled(
  harness: Harness,
  key: string,
  enabled: boolean,
): Promise<void> {
  return pluginStateFor(harness).writeGlobalEnabled(key, enabled);
}

// --- market library asset file listing / reading（资源市场查看器通道）---

/** List files under an absolute directory (symlinks followed, hidden entries
 * skipped), paths relative to that directory. The caller resolves the library
 * root + asset relPath — this only walks; containment is the caller's job. */
export async function listAssetDirFiles(dir: string): Promise<AssetEntry[]> {
  const out: AssetEntry[] = [];
  const walk = async (cur: string, rel: string): Promise<void> => {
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
      if ((e.isDirectory() || e.isSymbolicLink()) && (await isDirectoryFollow(childAbs))) {
        await walk(childAbs, childRel);
      } else if (e.isFile() || e.isSymbolicLink()) {
        try {
          const s = await stat(childAbs);
          if (s.isFile()) {
            out.push({ absPath: childAbs, relPath: childRel, category: 'skill', mtimeMs: s.mtimeMs });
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

/** Resolve a file inside an absolute asset directory with symlink containment. */
export async function resolveAssetDirFile(dir: string, relPath: string): Promise<{ abs: string; size: number }> {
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
    throw new AssetNotFoundError(`Resolved path escapes the asset directory: "${relPath}"`);
  }
  return { abs, size: s.size };
}

/** Read a text file from an absolute directory, confined to it (relative posix
 * path, `..` rejected, symlink-resolved containment). */
export async function readAssetDirFile(dir: string, relPath: string): Promise<ProjectFile> {
  const { abs, size } = await resolveAssetDirFile(dir, relPath);
  if (size > MAX_BYTES) {
    throw new FileTooLargeError(`File exceeds ${MAX_BYTES} bytes: "${relPath}"`);
  }
  const content = await readFile(abs, 'utf-8');
  return { content, size };
}
