import { readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import type { Harness } from '@weavecode/core';
import type { PluginSurface } from '@weavecode/harness';
import { hashFile } from '../install/fingerprint.js';
import { fileAssetTargetDir, type FileAssetCategory } from '../install/file-assets.js';
import { assetSurfaceFor, pluginSurfaces } from '../surfaces.js';
import { marketIdOf } from '../market/identity.js';
import type { ToolkitPack } from './toolkit-scan.js';

/**
 * 工具包的文件管线与落盘账本：启用落盘计划（表面解包）、`.weave/toolkit/<id>.json`
 * 账本读写、项目插件位旧副本自愈与清理。服务编排在 `toolkit.ts`。
 */

/** 启用时写入的包级记录（marker + checksum，`.weave/toolkit/<id>.json`）。 */
export interface ToolkitRecord {
  packId: string;
  provenance: ToolkitPack['provenance'];
  sourceRoot: string;
  sourceDir: string;
  enabledAt: string;
  /** 相对项目根的 posix 路径 → 启用时内容 sha256（禁用比对改写用）。 */
  files: Record<string, string>;
}

interface FileCopy {
  src: string;
  /** 相对项目根的 posix 路径。 */
  rel: string;
}

export function toPosix(p: string): string {
  return p.split(path.sep).join('/');
}

export function recordPathFor(projectPath: string, packId: string): string {
  return path.join(projectPath, '.weave', 'toolkit', `${packId}.json`);
}

export async function readRecord(p: string): Promise<ToolkitRecord | null> {
  try {
    const raw = JSON.parse(await readFile(p, 'utf8')) as ToolkitRecord;
    return raw && typeof raw === 'object' && typeof raw.packId === 'string' ? raw : null;
  } catch {
    return null;
  }
}

/** 管线①判定：带插件包清单的包，或 mods-only 包（mods 是插件的一种，
 * 走「全局安装 + 项目启用」，不落表面解包）。 */
export function isPluginPack(pack: ToolkitPack): boolean {
  return pack.ccPack || pack.kind === 'mod';
}

/** 插件管线适用的 harness 面：有插件面且启用粒度含项目档（工具包启用是项目级）。 */
export function pluginPipelineSurfaces(): Array<{ harness: Harness; surface: PluginSurface }> {
  return pluginSurfaces().filter(({ surface }) => surface.pluginScopes().includes('project'));
}

/** 该包的插件管线目标（`targets` ∩ 插件管线面）。 */
export function pluginTargetsOf(pack: ToolkitPack): Array<{ harness: Harness; surface: PluginSurface }> {
  const pipeline = pluginPipelineSurfaces();
  return pack.targets.flatMap((harness) => {
    const hit = pipeline.find((p) => p.harness === harness);
    return hit ? [hit] : [];
  });
}

/** 各 harness 的项目插件位目录。 */
export function projectPluginDirs(projectPath: string): string[] {
  return pluginSurfaces().map(({ surface }) => surface.projectPluginDir(projectPath));
}

async function walkFiles(
  base: string,
  relBase: string,
  out: Array<{ rel: string; abs: string }>,
): Promise<void> {
  let entries;
  try {
    entries = await readdir(path.join(base, ...relBase.split('/').filter(Boolean)), {
      withFileTypes: true,
    });
  } catch {
    return;
  }
  for (const entry of entries) {
    // 只剔除仓库噪音（node_modules/.git）。
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
    if (entry.isDirectory()) await walkFiles(base, rel, out);
    else out.push({ rel, abs: path.join(base, ...rel.split('/')) });
  }
}

/** 该 harness 的项目级单文件资产落点；null = 没有这个面。 */
function projectAssetDir(
  category: FileAssetCategory,
  harness: Harness,
  projectPath: string,
): string | null {
  try {
    return fileAssetTargetDir(category, harness, 'project', projectPath, homedir());
  } catch {
    return null;
  }
}

/**
 * 启用落盘计划（五闸④的唯一事实源）：按 `targets` 分流——
 * - 插件包 × 插件管线目标 → **零项目落盘**（全局安装 + 项目启用，见 enable；
 *   宿主不加载项目插件位副本）；
 * - skills × 其余 harness → 各自 `projectSkillsRoots()[0]`；
 * - 裸表面 × `targets` 里每个 harness → 各自的 `skills|commands|agents` 项目面
 *   （surface 报「无此面」即跳过）；非 `targets` 内的 harness 表面零条目。
 */
export async function buildFilePlan(projectPath: string, pack: ToolkitPack): Promise<FileCopy[]> {
  const plan: FileCopy[] = [];
  const pipelineHarnesses = new Set(
    isPluginPack(pack) ? pluginTargetsOf(pack).map((t) => t.harness) : [],
  );

  if (pack.skills.length > 0) {
    for (const harness of pack.targets) {
      if (pipelineHarnesses.has(harness)) continue; // 插件包由全局安装覆盖
      // 批 4a：skills 表面单一事实源 = AssetSurface.projectSkillsRoots()（[0] = 落点）
      const skillsBase = assetSurfaceFor(harness).projectSkillsRoots()[0];
      for (const skill of pack.skills) {
        const files: Array<{ rel: string; abs: string }> = [];
        await walkFiles(path.join(pack.dir, 'skills', skill), '', files);
        for (const f of files) {
          plan.push({ src: f.abs, rel: `${skillsBase}/${skill}/${f.rel}` });
        }
      }
    }
  }

  // 裸表面包的单文件资产：有没有这个项目级表面归 surface 自己说（无面即抛 → 跳过）
  if (!isPluginPack(pack)) {
    for (const harness of pack.targets) {
      for (const [dirName, category] of [
        ['commands', 'command'],
        ['agents', 'agent'],
      ] as const) {
        const srcBase = path.join(pack.dir, dirName);
        const files: Array<{ rel: string; abs: string }> = [];
        await walkFiles(srcBase, '', files);
        if (files.length === 0) continue;
        const targetDir = projectAssetDir(category, harness, projectPath);
        if (!targetDir) continue;
        for (const f of files) {
          const name = f.rel.split('/').pop()!;
          plan.push({
            src: f.abs,
            rel: toPosix(path.relative(projectPath, path.join(targetDir, name))),
          });
        }
      }
    }
  }
  return plan;
}

/**
 * 项目内「哪个文件是哪个仓库铺下来的」——落盘记录（`.weave/toolkit/<id>.json`）
 * 是唯一能回答此问的事实：记录写着包从哪个目录装来（`sourceDir`），市场身份经
 * `marketIdOf` 取。不在任何市场下的包（手加目录）没有仓库可归，不打标记；用户
 * 自己写的文件同样不在记录里，也就不打标记。
 */
export async function projectFileNamespaces(projectPath: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const dir = path.join(projectPath, '.weave', 'toolkit');
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return out; // 从未启用过任何包
  }
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const record = await readRecord(path.join(dir, name));
    const namespace = record ? marketIdOf(record.sourceDir) : undefined;
    if (!record || !namespace) continue;
    for (const rel of Object.keys(record.files)) out.set(rel, namespace);
  }
  return out;
}

/**
 * uninstall 面：所有包落盘记录的 rel → 启用时内容 sha256。与
 * `projectFileNamespaces` 同源（`.weave/toolkit/*.json` 是唯一事实），多了
 * 内容指纹——uninstall 只删当前内容仍与安装时一致的文件，用户改过的留下。
 */
export async function projectPackFiles(projectPath: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const dir = path.join(projectPath, '.weave', 'toolkit');
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return out; // 从未启用过任何包
  }
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const record = await readRecord(path.join(dir, name));
    if (!record) continue;
    for (const [rel, sha] of Object.entries(record.files)) {
      if (typeof sha === 'string') out.set(rel, sha);
    }
  }
  return out;
}

export async function fileExists(p: string): Promise<boolean> {
  try {
    await readFile(p);
    return true;
  } catch {
    return false;
  }
}

/** 删除文件后自底向上清理空目录（直到项目根；非空目录保留 = 用户内容）。 */
export async function pruneEmptyDirs(projectPath: string, fileRels: string[]): Promise<void> {
  const candidates = new Set<string>();
  for (const rel of fileRels) {
    let dir = path.posix.dirname(rel);
    while (dir && dir !== '.' && dir !== '/') {
      candidates.add(dir);
      dir = path.posix.dirname(dir);
    }
  }
  const sorted = [...candidates].sort((a, b) => b.split('/').length - a.split('/').length);
  for (const rel of sorted) {
    const abs = path.join(projectPath, ...rel.split('/'));
    try {
      const entries = await readdir(abs);
      if (entries.length === 0) await rm(abs, { recursive: true, force: true });
    } catch {
      // 目录已消失/不可读——跳过
    }
  }
}

/**
 * 读记录 + 存量项目插件副本自愈（仿 healMeta）：旧管线把插件包复制进项目
 * 插件位，宿主从不加载（H4）——按 checksum 删副本并重写记录；用户改写过的
 * 文件保留（由 legacyCopies 报出，清理走显式端点）。
 */
export async function readRecordHealed(
  projectPath: string,
  packId: string,
): Promise<ToolkitRecord | null> {
  const recPath = recordPathFor(projectPath, packId);
  const record = await readRecord(recPath);
  if (!record) return null;
  const bases = projectPluginDirs(projectPath)
    .map((dir) => toPosix(path.relative(projectPath, dir)))
    .filter((rel) => rel !== '' && rel !== '.');
  const legacy = Object.keys(record.files).filter((rel) =>
    bases.some((base) => rel.startsWith(`${base}/`)),
  );
  if (legacy.length === 0) return record;
  const removed: string[] = [];
  for (const rel of legacy) {
    const abs = path.join(projectPath, ...rel.split('/'));
    if ((await hashFile(abs)) === record.files[rel]) {
      await rm(abs, { force: true });
      removed.push(rel);
    }
    delete record.files[rel];
  }
  await pruneEmptyDirs(projectPath, removed);
  await writeFile(recPath, JSON.stringify(record, null, 2) + '\n', 'utf8');
  return record;
}

/** 项目插件位残留清单（readRecordHealed 覆盖不到的孤儿副本在此报出）。 */
export async function scanLegacyCopies(projectPath: string): Promise<string[]> {
  const out: string[] = [];
  for (const dir of projectPluginDirs(projectPath)) {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      out.push(toPosix(path.relative(projectPath, path.join(dir, e.name))));
    }
  }
  return out.sort();
}

/** 幂等清理项目插件位残留（宿主不加载的死数据，清理不改变任何加载行为）。 */
export async function cleanupLegacyCopies(projectPath: string): Promise<{ removed: string[] }> {
  const removed: string[] = [];
  for (const dir of projectPluginDirs(projectPath)) {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      await rm(abs, { recursive: true, force: true });
      removed.push(toPosix(path.relative(projectPath, abs)));
    }
    try {
      if ((await readdir(dir)).length === 0) await rm(dir, { recursive: true, force: true });
    } catch {
      // 目录已消失——跳过
    }
  }
  return { removed: removed.sort() };
}
