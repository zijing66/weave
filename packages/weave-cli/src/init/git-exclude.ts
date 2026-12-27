import path from 'node:path';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { LOCAL_INSTRUCTION_FILES, logger } from '@weavecode/core';
import { HARNESS_DRIVERS } from '@weavecode/harness';
import { t } from '../i18n/index.js';
import { findGitRepoRoot, resolveGitDir } from './git-commit.js';
import { WEAVE_RUNTIME_EXCLUDES } from './weave-runtime-paths.js';

/**
 * weave 生成物的 git 免登记（`.git/info/exclude`，2026-11-13 用户裁决「init
 * 完全无污染」；2026-11-27 收窄裁决：**只免登记 weave 自己的运行态**）。
 *
 * `.claude/` / `.codex/` 里的 settings/skills/commands/agents 是用户可审阅、
 * 可提交的项目资产，weave 不替用户决定排除——整目录 exclude 会把它们从
 * `git status` 里藏掉。exclude 只收：`.weave/`（运行态）、本机私有指令文件
 * （`CLAUDE.local.md` / `AGENTS.override.md`，机器本地、不进仓）与各 harness
 * 项目档 MCP 配置（daemon 托管 MCP 会写入项目 Bearer token，落点经
 * `AssetSurface.mcpDest` 派生）。用户的根 `.gitignore` 永不碰。exclude 的
 * per-clone 语义恰好正确：协作者自己跑 weave init 时各自拿到自己的 exclude
 * 块。git 仓缺席时静默跳过。
 *
 * 写入走 `# weave:start/end` 标记块（与 CLAUDE.md 管理块同约定）：重跑 init
 * 原地替换，幂等（含 2026-11-13 旧形 `.claude/ .codex/` 整目录行的升级）。
 */

export const EXCLUDE_BLOCK_START = '# weave:start';
export const EXCLUDE_BLOCK_END = '# weave:end';

/** 免登记名单：weave 运行态目录 + local 指令文件 + 项目档 MCP 配置（含项目令牌）。 */
export function excludeEntries(): readonly string[] {
  const projectMcpFiles = new Set<string>();
  for (const driver of Object.values(HARNESS_DRIVERS)) {
    const assets = driver.assets;
    if (!assets?.mcpScopes().includes('project')) continue;
    const dest = assets.mcpDest('project', '');
    if (dest) projectMcpFiles.add(dest);
  }
  return [...WEAVE_RUNTIME_EXCLUDES, ...LOCAL_INSTRUCTION_FILES, ...projectMcpFiles];
}

/**
 * Ensure the repo's `info/exclude` carries weave's block. Idempotent; a no-op
 * outside a git repository (matches nested-gitignore behaviour).
 */
export async function ensureGitExcludes(targetDir: string): Promise<void> {
  const repoRoot = await findGitRepoRoot(targetDir);
  if (!repoRoot) return;
  const gitDir = await resolveGitDir(repoRoot);
  if (!gitDir) return;

  const excludePath = path.join(gitDir, 'info', 'exclude');
  const existing = (await readFile(excludePath, 'utf-8').catch(() => null)) ?? '';
  const startIdx = existing.indexOf(EXCLUDE_BLOCK_START);
  const endIdx = existing.indexOf(EXCLUDE_BLOCK_END);

  const block = `${EXCLUDE_BLOCK_START}\n${excludeEntries().join('\n')}\n${EXCLUDE_BLOCK_END}\n`;

  if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
    // 标记块已在：行集等于当前名单就是幂等命中；不等（旧形 `.claude/` 整目录
    // 行等）= 用户块外内容原样、weave 段原地替换——init 即修正过时配置。
    const current = existing.slice(startIdx, endIdx + EXCLUDE_BLOCK_END.length) + '\n';
    if (current === block) return;
    // block 自带收尾换行；旧段后的换行不再重复（否则块尾双 \n）
    const tail = existing.slice(endIdx + EXCLUDE_BLOCK_END.length);
    const merged = existing.slice(0, startIdx) + block + (tail.startsWith('\n') && !tail.startsWith('\n\n') ? tail.slice(1) : tail);
    await writeFile(excludePath, merged, 'utf-8');
    logger.dim(t('init.exclude.updated', { file: path.relative(repoRoot, excludePath) }));
    return;
  }

  const merged =
    startIdx !== -1 || endIdx !== -1
      ? existing // 半截块（手动删了一半）：不猜，原样保留
      : existing.replace(/\s*$/, '') + (existing.trim() ? '\n\n' : '') + block;

  await mkdir(path.dirname(excludePath), { recursive: true });
  await writeFile(excludePath, merged, 'utf-8');
  logger.dim(t('init.exclude.done', { file: path.relative(repoRoot, excludePath) }));
}
