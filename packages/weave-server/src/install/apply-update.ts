import { rm, cp, mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { existsSync } from 'node:fs';
import type { Harness, ToolScope } from '@weavecode/core';
import { applyStatuslineConfig } from '../statusline/manager.js';
import { readStatuslineConfig } from '../statusline/manager.js';
import { projectHarnessIds } from '../daemon/project-harnesses.js';
import {
  buildLibraryIndex,
  findSkillSource,
  findMcpSource,
  findFileAssetSource,
  type LibraryIndex,
} from './library-index.js';
import { detectUpdates, type UpdateReport } from './updates.js';
import { forgetInstalled, readInstalledLedger } from './install-ledger.js';
import { materializePluginTemplate } from './plugin-templates.js';
import { applyInitFile } from './init-files.js';
import { FingerprintCache } from './fingerprint.js';
import { FILE_ASSET_SPECS, fileAssetTargetDir, isFileAssetCategory } from './file-assets.js';
import { assetSurfaceFor } from '../surfaces.js';
import type { LibraryRow } from '../repositories/libraries.js';

/**
 * Apply updates — overwrite installed assets with their library sources.
 *
 * Update = destructive overwrite: the installed copy is removed and replaced
 * with the current source content. Any local edits to the installed copy are
 * lost. The UI must surface this clearly before invoking.
 *
 * Scope + agent are honoured:
 *   project skill → `.claude/skills/` (claude) · `.codex/skills/` (codex)
 *   user    skill → `~/.claude/skills/` (claude) · `~/.agents/skills/` (codex)
 *   project mcp   → `.mcp.json`, user mcp → `~/.claude.json`
 *   codex  mcp    → `~/.codex/config.toml` (agent: 'codex')
 *   file assets   → the kind's project dir (see file-assets.ts)
 */

export interface ApplyUpdateInput {
  category: 'skill' | 'mcp' | 'command' | 'agent' | 'workflow' | 'rule' | 'output-style' | 'init';
  name: string;
  /** skill/file-asset 内部只问 `=== 'user'`（local 落 project 分支）；MCP 直传 surface。 */
  scope: ToolScope;
  /** Which harness's surface to refresh. */
  harness: Harness;
}

/** Overwrite one installed asset from its library source. */
export async function applyUpdate(
  projectPath: string,
  input: ApplyUpdateInput,
  index?: LibraryIndex,
  libraries?: LibraryRow[],
): Promise<void> {
  const idx =
    index ?? (libraries ? await buildLibraryIndex(libraries) : await buildLibraryIndex([]));
  const harness = input.harness;

  if (input.category === 'skill') {
    const src = findSkillSource(idx, input.name);
    if (!src) throw new Error(`No library source for skill "${input.name}"`);
    const skillsRoot =
      input.scope === 'user'
        ? // 全局根经 surface 取（codex current 根 = ~/.agents/skills，原硬编码
          // ~/.codex/skills 是批 4a 欠账）
          assetSurfaceFor(harness).globalSkillsRoots(homedir())[0]
        : // 项目根同经 surface 取（原写死 `.codex`/`.claude` 二分）
          path.join(projectPath, ...assetSurfaceFor(harness).projectSkillsRoots()[0].split('/'));
    const targetDir = path.join(skillsRoot, input.name);
    await rm(targetDir, { recursive: true, force: true });
    await cp(src.dirPath, targetDir, { recursive: true });
    return;
  }

  if (isFileAssetCategory(input.category)) {
    const src = findFileAssetSource(idx, input.category, input.name);
    if (!src) throw new Error(`No library source for ${input.category} "${input.name}"`);
    const targetDir = fileAssetTargetDir(
      input.category,
      harness,
      input.scope === 'user' ? 'user' : 'project',
      projectPath,
      homedir(),
    );
    await mkdir(targetDir, { recursive: true });
    const target = path.join(targetDir, `${input.name}${FILE_ASSET_SPECS[input.category].ext}`);
    await rm(target, { force: true });
    await cp(src.filePath, target);
    return;
  }

  // mcp
  const src = findMcpSource(idx, input.name);
  if (!src) throw new Error(`No library source for MCP "${input.name}"`);
  // MCP 的写就是 upsert（表示法归 surface）：刷新 = 用源内容再写一遍，不必先删。
  await assetSurfaceFor(harness).mcpWrite(input.scope, projectPath, homedir(), input.name, src.config);
}

/**
 * Sync every outdated, non-custom asset in a project. Returns a summary of what
 * was updated. Skills and MCP entries with no library source are skipped.
 */
export async function syncAll(
  projectPath: string,
  libraries: LibraryRow[],
  cache: FingerprintCache,
  index?: LibraryIndex,
): Promise<{ updated: ApplyUpdateInput[]; skipped: number; removed: string[] }> {
  const idx = index ?? (await buildLibraryIndex(libraries));
  const report = await detectUpdates(projectPath, libraries, cache, idx);
  const updated: ApplyUpdateInput[] = [];
  for (const s of report.skills) {
    if (s.custom || !s.outdated) continue;
    await applyUpdate(
      projectPath,
      { category: 'skill', name: s.name, scope: s.scope, harness: s.harness },
      idx,
    );
    updated.push({ category: 'skill', name: s.name, scope: s.scope, harness: s.harness });
  }
  for (const m of report.mcp) {
    if (m.custom || !m.outdated) continue;
    await applyUpdate(projectPath, { category: 'mcp', name: m.name, scope: m.scope, harness: m.harness }, idx);
    updated.push({ category: 'mcp', name: m.name, scope: m.scope, harness: m.harness });
  }
  for (const f of report.files) {
    if (f.custom || !f.outdated) continue;
    await applyUpdate(
      projectPath,
      { category: f.category, name: f.name, scope: f.scope, harness: f.harness },
      idx,
    );
    updated.push({ category: f.category, name: f.name, scope: f.scope, harness: f.harness });
  }
  // 项目插件模板：源在项目自己的 `.weave/plugins`，显式同步动作覆盖物化。
  for (const t of report.pluginTemplates) {
    if (!t.outdated) continue;
    await materializePluginTemplate(t);
    updated.push({ category: t.category, name: t.name, scope: 'project', harness: t.harness });
  }
  // init 生成物：只落「不进 git」的（applyInitFile 内部再挡一道）；会进 git 的
  // 那部分留给用户跑 `weave init`，同步域不代写。
  for (const f of report.initFiles) {
    if (!(await applyInitFile(f))) continue;
    updated.push({ category: 'init', name: f.relPath, scope: 'project', harness: f.harness });
  }
  const removed = await sweepOrphanSkills(projectPath, report, libraries);
  return { updated, skipped: 0, removed };
}

/**
 * 孤儿清扫：库装过的 skill、库还在却不再提供它（包方下线）→ 删掉盘上副本并
 * 出账。只动账本上记了来源库的（RPG/手装的不记 libraryId，天然不动）；库本身
 * 被删的跳过——删市场副本 ≠ 卸载。
 */
async function sweepOrphanSkills(
  projectPath: string,
  report: UpdateReport,
  libraries: LibraryRow[],
): Promise<string[]> {
  const ledger = await readInstalledLedger(projectPath);
  if (!ledger.some((r) => r.category === 'skill' && r.libraryId !== undefined)) return [];
  const removed: string[] = [];
  for (const s of report.skills) {
    if (s.scope !== 'project' || !s.custom) continue;
    const record = ledger.find(
      (r) => r.category === 'skill' && r.name === s.name && r.agent === s.harness && r.libraryId !== undefined,
    );
    if (!record) continue;
    // 来源库已不在注册表 → 库被删，不是 skill 被下线，不动（删市场副本 ≠ 卸载）。
    if (!libraries.some((l) => l.id === record.libraryId)) continue;
    const target = path.join(projectPath, ...assetSurfaceFor(s.harness).projectSkillsRoots()[0].split('/'), s.name);
    if (!existsSync(target)) continue;
    await rm(target, { recursive: true, force: true });
    await forgetInstalled(projectPath, { category: 'skill', name: s.name, agent: s.harness });
    removed.push(`${s.name} (${s.harness})`);
  }
  return removed;
}

/**
 * Re-apply the statusline config (regenerates the script + settings entry).
 * Used when weave itself upgrades and the generator output changes.
 */
export async function refreshStatusline(projectPath: string): Promise<void> {
  const config = await readStatuslineConfig(projectPath);
  await applyStatuslineConfig(projectPath, config, await projectHarnessIds(projectPath));
}
