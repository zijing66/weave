import { readFile, writeFile, mkdir, access } from 'node:fs/promises';
import path from 'node:path';
import type { StatuslineSurface } from '../driver.js';
import { generateStatuslineScript } from '../claude/statusline/generator.js';
import type { StatuslineConfig } from '../claude/statusline/config.js';
import { AGY_STATUSLINE_SEGMENTS } from './statusline-segments.js';
import { agyHome } from './home.js';

const HELPERS_DIR = '.agents/helpers';
const STATUSLINE_SCRIPT = 'statusline.cjs';
const AGY_SETTINGS_FILE = 'settings.json';

async function pathExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * agy 的 statusline 接线：`~/.gemini/antigravity-cli/settings.json` 的
 * `statusLine` 键（1.5.24 实测文法 = `{command, enabled}`，裸命令串——没有
 * claude 的 type/padding/refreshInterval，渲染节奏宿主自管）。agy 无项目级
 * statusline 配置面，只认家目录档；幂等，其余键原样保留。`refreshInterval`
 * 入参被丢掉（槽位契约带它，agy 的键形不收）。
 */
export async function ensureAgySettingsStatusLine(
  _projectPath: string,
  opts: { scriptPath: string; refreshInterval: number },
): Promise<void> {
  const file = path.join(agyHome(), AGY_SETTINGS_FILE);
  const isWindows = process.platform === 'win32';
  let settings: Record<string, unknown> = {};
  if (await pathExists(file)) {
    try {
      settings = JSON.parse(await readFile(file, 'utf-8')) as Record<string, unknown>;
    } catch {
      settings = {};
    }
  }
  const command = isWindows ? `node "${opts.scriptPath}"` : `node ${opts.scriptPath}`;
  settings['statusLine'] = { command, enabled: true };
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(settings, null, 2)}\n`, 'utf-8');
}

/**
 * Antigravity 的状态栏面（2026-12-05 活体取证）：`/statusline <command>` 配置
 * 自定义 shell 命令，JSON 走 stdin（claude 同构 schema：context_window.used_
 * percentage / model.display_name / version / exceeds_200k_tokens / workspace
 * 全同名），命令 stdout = 状态栏。agy 特有 agent_state / vcs.type /
 * terminal_width；缺席 cost / rate_limits / output_style / pr / worktree /
 * agent / vim / fast_mode（effort 在 model.effort 里，生成脚本已兼容）。
 *
 * 渲染器 = claude 的生成脚本（平移复用，块只渲染有数据的）；`facts` 缺席——
 * agy 的 statusline runner 无 claude 式 git 缓存文件，对话页底条的 git 块对
 * agy 项目不摆（与 codex 同口径，不摆空壳）。
 */
export const ANTIGRAVITY_STATUSLINE: StatuslineSurface = {
  segments: AGY_STATUSLINE_SEGMENTS,
  tui: 'injectable',
  scriptRelPath: `${HELPERS_DIR}/${STATUSLINE_SCRIPT}`,
  generate: (config, ctx) => generateStatuslineScript(config as StatuslineConfig, ctx),
  wire: ensureAgySettingsStatusLine,
};
