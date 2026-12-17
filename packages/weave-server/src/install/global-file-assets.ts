import { lstat, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { HARNESS_DIRS, type Harness } from '@weavecode/core';
import type { GlobalFileAssetDir } from '@weavecode/harness';
import { classifyAsset } from '../watch/classifier.js';
import { PluginModsSniffer } from '../watch/plugin-mods.js';
import type { AssetEntry } from '../watch/types.js';
import { assetSurfaces } from '../surfaces.js';
import { installedPluginNamespaces } from './global-config.js';

/**
 * Machine-level file assets backing the global 文件资产 tree.
 *
 * This is deliberately NOT a home-directory walk: only the known harness
 * directories are listed (each harness's AssetSurface declares them), each of
 * which holds a handful of files, with depth and entry caps as a second guard.
 * Internal Claude trees (projects/, shell-snapshots/) are never touched, and
 * skills/ are skipped at any depth — skills have their own page. plugins/ IS
 * descended (installed plugins surface in the tree), but its marketplace data
 * and plugin registry metadata stay out; the plugins subtree gets a deeper
 * depth budget than the plain config dirs.
 *
 * Entries are keyed by a tool-prefixed relPath (`.claude/commands/x.md`,
 * `.codex/config.toml`), so the web tree naturally grows one root node per
 * harness tool: two roots on the 全部 tab, one on a tool's own tab.
 */

/** Directory names never descended into at any depth (own page / noise). */
const SKIP_DIRS = new Set(['skills', 'node_modules', '.git']);
/** Inside a plugin subtree, these dir names are registry data, not assets. */
const PLUGIN_SUBTREE_SKIP = new Set(['marketplaces', 'data', '.in_use']);

const MAX_DEPTH = 6;
/** Plugin packages nest deeper (vendor/plugin/version/src/…). */
const PLUGIN_MAX_DEPTH = 10;
const MAX_ENTRIES = 5000;

interface RootSpec {
  harness: Harness;
  /** Tool prefix used in relPaths — doubles as the tree's root node. */
  prefix: string;
  dirs: GlobalFileAssetDir[];
  files: string[];
  /** Plugin subtree root relative to home (posix), when the harness has one. */
  pluginRoot?: string;
}

function rootSpecs(home: string): RootSpec[] {
  return assetSurfaces().flatMap((surface): RootSpec[] => {
    const dirs = surface.globalFileAssetDirs?.() ?? [];
    const files = surface.globalFileAssetFiles?.() ?? [];
    if (dirs.length === 0 && files.length === 0) return [];
    const cache = surface.pluginCacheDir?.(home);
    const pluginRoot = cache
      ? path.dirname(path.relative(home, cache).split(path.sep).join('/'))
      : undefined;
    return [
      {
        harness: surface.harness,
        prefix: HARNESS_DIRS[surface.harness].userDir,
        dirs,
        files,
        ...(pluginRoot ? { pluginRoot } : {}),
      },
    ];
  });
}

/** One file entry, or null when it vanished / is not a regular file. */
async function entryFor(
  abs: string,
  rel: string,
  sniffer: PluginModsSniffer,
  harness: Harness,
): Promise<AssetEntry | null> {
  try {
    const lst = await lstat(abs);
    const isLink = lst.isSymbolicLink();
    // A symlinked file reports the TARGET's mtime (target edits must bump
    // change detection); a broken link throws and is simply omitted.
    const st = isLink ? await stat(abs) : lst;
    if (!st.isFile()) return null;
    let category = classifyAsset(rel);
    if (category === 'plugin') category = sniffer.refine(category, rel, abs);
    return {
      absPath: abs,
      relPath: rel,
      category,
      harness,
      mtimeMs: st.mtimeMs,
      ...(isLink ? { isSymlink: true } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * 一次遍历返回该子树下的全部条目。同层各项并行处理——串行版在
 * `~/.claude/plugins`（深度 10）上是成百次 `lstat`/`readdir` 排队，实测 200ms；
 * 结果在调用方按 relPath 排序，故并行不影响输出。
 */
async function walk(
  absDir: string,
  relDir: string,
  depth: number,
  maxDepth: number,
  sniffer: PluginModsSniffer,
  harness: Harness,
  pluginRoots: readonly string[],
): Promise<AssetEntry[]> {
  if (depth > maxDepth) return [];
  let entries;
  try {
    entries = await readdir(absDir, { withFileTypes: true });
  } catch {
    return []; // absent or unreadable — a whitelist probe, not an error
  }
  const per = await Promise.all(
    entries.map(async (e): Promise<AssetEntry[]> => {
      const abs = path.join(absDir, e.name);
      const rel = `${relDir}/${e.name}`;
      if (e.isDirectory()) {
        if (skipDir(rel, e.name, pluginRoots)) return [];
        return walk(abs, rel, depth + 1, maxDepth, sniffer, harness, pluginRoots);
      }
      if (e.isSymbolicLink()) {
        // A symlinked directory (e.g. commands/ pointed at a repo) is descended
        // like the watcher follows links; a symlinked file becomes an entry.
        try {
          const st = await stat(abs);
          if (st.isDirectory()) {
            if (skipDir(rel, e.name, pluginRoots)) return [];
            return walk(abs, rel, depth + 1, maxDepth, sniffer, harness, pluginRoots);
          }
        } catch {
          return []; // broken link
        }
      }
      const entry = await entryFor(abs, rel, sniffer, harness);
      return entry ? [entry] : [];
    }),
  );
  return per.flat();
}

/** Global skips (any depth) plus the plugins-subtree data skips. */
function skipDir(rel: string, name: string, pluginRoots: readonly string[]): boolean {
  if (SKIP_DIRS.has(name)) return true;
  return pluginRoots.some((r) => rel.startsWith(`${r}/`)) && PLUGIN_SUBTREE_SKIP.has(name);
}

/**
 * List every machine-level harness file weave knows about, bounded by the
 * whitelist above. `home` is injectable for tests.
 */
export async function listGlobalFileAssets(home: string = homedir()): Promise<AssetEntry[]> {
  const sniffer = new PluginModsSniffer({ revalidate: false }); // 请求级：同请求内复用结论
  const roots = rootSpecs(home);
  const pluginRoots = roots.flatMap((r) => (r.pluginRoot ? [r.pluginRoot] : []));
  const per = await Promise.all(
    roots.map(async (root): Promise<AssetEntry[]> => {
      const base = path.join(home, ...root.prefix.split('/'));
      const [files, dirs] = await Promise.all([
        Promise.all(
          root.files.map((f) =>
            entryFor(path.join(base, f), `${root.prefix}/${f}`, sniffer, root.harness),
          ),
        ),
        Promise.all(
          root.dirs.map((d) => {
            const relDir = `${root.prefix}/${d.dir}`;
            const maxDepth = relDir === root.pluginRoot ? PLUGIN_MAX_DEPTH : MAX_DEPTH;
            return walk(
              path.join(base, d.dir),
              relDir,
              1,
              maxDepth,
              sniffer,
              root.harness,
              pluginRoots,
            );
          }),
        ),
      ]);
      return [...files.filter((e): e is AssetEntry => e !== null), ...dirs.flat()];
    }),
  );
  const out = per.flat();
  // 仓库标记：插件铺下来的文件按安装记录归属（同一份记录里的目录可能嵌套，取最长
  // 命中的那个）；用户自己写的配置不属于任何仓库，不打标记。
  const plugins = await installedPluginNamespaces(home);
  out.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return out.slice(0, MAX_ENTRIES).map((e) => {
    const ns = namespaceOf(e.absPath, plugins);
    return ns ? { ...e, namespace: ns } : e;
  });
}

/** `abs` 落在哪个已装插件目录里（最长前缀；命中处即该插件的市场身份）。 */
function namespaceOf(
  abs: string,
  plugins: Array<{ dir: string; namespace: string }>,
): string | undefined {
  let best: { dir: string; namespace: string } | undefined;
  for (const p of plugins) {
    const rel = path.relative(path.resolve(p.dir), path.resolve(abs));
    if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) continue;
    if (!best || p.dir.length > best.dir.length) best = p;
  }
  return best?.namespace;
}
