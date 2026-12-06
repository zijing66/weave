import path from 'node:path';
import { readdir, readFile, writeFile, unlink } from 'node:fs/promises';
import {
  type InitComponents,
  type SkillsConfig,
  DEFAULT_SKILLS,
  HARNESS_DIRS,
  logger,
  resolveComponents,
} from '@weavecode/core';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore — weave-templates is symlinked via pnpm workspaces
import { templateRegistry } from '@weavecode/templates';
import { InitPipeline, ensureDir, writeFileIfAbsent, type InitContext } from '@weavecode/harness';
import { readStatuslineConfig, generateStatuslineScript } from '@weavecode/server';
import { WEAVE_HELPER_MARKER } from './claude.js';
import { type SurfaceRecords } from '../types.js';
import { t } from '../../i18n/index.js';

/**
 * Antigravity init 模板：ensureDirs（`.agents/` 按 `HARNESS_DIRS.antigravity`）、
 * copySkills 与 writeHelpers（statusline.cjs——第 3 阶段起的 statusline 面）真执行，
 * 其余钩子 `skip(step, 无对等面)`。仅当用户显式选择 antigravity 才会跑。
 */
export class AntigravityInitTemplate extends InitPipeline {
  readonly records: SurfaceRecords = {
    created: { directories: [], files: [] },
    skipped: [],
    merged: [],
    updated: [],
    removed: [],
  };
  private readonly force: boolean;
  private readonly components: InitComponents;
  private readonly skills: SkillsConfig;
  private readonly agyDir: string;
  private readonly skillsDir: string;
  private readonly helpersDir: string;

  constructor(ctx: InitContext) {
    super(ctx);
    const components = resolveComponents(ctx.preset, ctx.components);
    const agyDir = path.join(ctx.targetDir, HARNESS_DIRS.antigravity.projectDir);
    this.force = ctx.force;
    this.components = components;
    this.skills = { ...DEFAULT_SKILLS, ...ctx.skills };
    this.agyDir = agyDir;
    this.skillsDir = path.join(agyDir, 'skills');
    this.helpersDir = path.join(agyDir, 'helpers');
  }

  protected async ensureDirs(): Promise<void> {
    await ensureDir(this.agyDir);
    this.records.created.directories.push(this.agyDir);
    if (this.components.skills) {
      await ensureDir(this.skillsDir);
      this.records.created.directories.push(this.skillsDir);
    }
    if (this.components.helpers) {
      await ensureDir(this.helpersDir);
      this.records.created.directories.push(this.helpersDir);
    }
  }

  protected writeSettings(): void {
    this.skipNoFace('writeSettings');
  }

  protected writeMcp(): void {
    this.skipNoFace('writeMcp');
  }

  protected async copySkills(): Promise<void> {
    if (this.components.skills && this.skills.core) {
      const srcDir = templateRegistry.getSkillsSourceDir();
      await copyTemplateDir(srcDir, this.skillsDir, this.force, this.records);
    }
  }

  protected copyCommands(): void {
    this.skipNoFace('copyCommands');
  }

  protected copyAgents(): void {
    this.skipNoFace('copyAgents');
  }

  protected override injectPluginTemplates(): void {
    this.skipNoFace('injectPluginTemplates');
  }

  protected async writeHelpers(): Promise<void> {
    if (!this.components.helpers) return;
    // statusline.cjs 是唯一 helper（hooks 归 ~/.gemini/config/hooks.json 全局面，
    // 不落项目 helpers）；生成与标记清扫规则同 claude 模板。
    const statuslineConfig = await readStatuslineConfig(this.ctx.targetDir);
    const helperFiles: [string, string][] = [
      ['statusline.cjs', generateStatuslineScript(statuslineConfig)],
    ];
    for (const [filename, content] of helperFiles) {
      const filePath = path.join(this.helpersDir, filename);
      const existing = await readTextIfPresent(filePath);
      if (existing === null || existing.includes(WEAVE_HELPER_MARKER)) {
        await writeFile(filePath, content, 'utf-8');
        if (existing === null) this.records.created.files.push(filePath);
        else this.records.updated.push(filePath);
      } else {
        this.records.skipped.push(filePath);
      }
    }
    const keep = new Set(helperFiles.map(([filename]) => filename));
    try {
      for (const entry of await readdir(this.helpersDir, { withFileTypes: true })) {
        if (!entry.isFile() || keep.has(entry.name)) continue;
        const legacyPath = path.join(this.helpersDir, entry.name);
        const content = await readTextIfPresent(legacyPath);
        if (content !== null && content.includes(WEAVE_HELPER_MARKER)) {
          await unlink(legacyPath);
          this.records.removed.push(legacyPath);
        }
      }
    } catch {
      // helpers 目录读取失败（不存在/权限）不阻断 init
    }
  }

  /** 无对等面跳过：步骤名/原因入 `skipped`/`skipReasons`，并即时 dim 提示。 */
  private skipNoFace(step: string): void {
    const reason = t('init.noPeerFace');
    this.skip(step, reason);
    logger.dim(t('init.stepSkipped', { step, reason }));
  }
}

async function readTextIfPresent(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, 'utf-8');
  } catch {
    return null;
  }
}

/**
 * Copy template files into the agy skills surface, recording per-file results
 * （与 codex 模板的同名 helper 行为等价：递归遍历，force 覆写，否则已有文件跳过）。
 */
async function copyTemplateDir(
  srcDir: string,
  destDir: string,
  force: boolean,
  records: SurfaceRecords,
): Promise<void> {
  try {
    for (const srcFile of await walkDir(srcDir)) {
      const rel = path.relative(srcDir, srcFile);
      const destFile = path.join(destDir, rel);
      const content = await readFile(srcFile, 'utf-8');
      const wrote = await writeFileIfAbsent(destFile, content, force);
      if (wrote) records.created.files.push(destFile);
      else records.skipped.push(destFile);
    }
  } catch (err) {
    logger.warn(t('init.copyTemplatesFailed', { srcDir, error: String(err) }));
  }
}

async function walkDir(dir: string): Promise<string[]> {
  const result: string[] = [];
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) result.push(...(await walkDir(full)));
      else result.push(full);
    }
  } catch {
    return result;
  }
  return result;
}
