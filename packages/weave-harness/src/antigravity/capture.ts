import { access, mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { HARNESS_EVENTS } from '@weavecode/core';
import type { CaptureDeps, CaptureScriptHealth, CaptureState, CaptureSurface } from '../driver.js';
import { generateHookHandler } from '../claude/capture.js';
import { agyHome, agySharedConfigDir } from './home.js';

/**
 * agy 采集集成（`~/.gemini/config/hooks.json` 的 weave 组 + hook-handler 脚本）。
 *
 * 与 codex 同构（capture 槽接口同形），差异三处：
 * 1. **hooks 形状 nested**——顶层必须 `{"hooks": {"<Event>": [...]}}`（claude 式
 *    顶层事件名 agy 报 `cannot unmarshal array into ... JSONHookSpec`，实测 1.5.24）。
 * 2. **三面共享**——`~/.gemini/config/hooks.json` 同时被 agy CLI / IDE / GUI 读，
 *    weave 写入必须幂等、只动自己的组（清扫判据 = 命令路径段）、绝不整文件重写。
 * 3. **无 async 条目**——agy 的 hook 条目只认 `{type, command, timeout(秒)}`；
 *    工具事件 headless 实测不触发，TUI 待测，v1 全同步。
 */

/**
 * weave 采集组的判据：命令指向 `antigravity-cli/helpers/hook-handler.cjs`。用
 * 相对段而非绝对路径——共享文件会被用户搬家，判据跟着内容走。
 */
export const AGY_HOOK_HANDLER_MARKER = 'antigravity-cli/helpers/hook-handler.cjs';

/** hook 窗口：脚本自带 2s 自杀守卫且恒 exit 0，15s 只是宿主侧兜底（agy 官方示例值）。 */
const HOOK_TIMEOUT_SEC = 15;

/** 订阅集：`HARNESS_EVENTS.antigravity` 全事件（headless 只触发四个是宿主行为，声明无害）。
 *  ErrorMessage 只在 transcript 兜底源出（hooks 无此事件），订阅了白装——排除。 */
export const AGY_HOOK_EVENTS: readonly string[] = HARNESS_EVENTS.antigravity.filter(
  (event) => event !== 'ErrorMessage',
);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toPosix(p: string): string {
  return p.replace(/\\/g, '/');
}

function hooksFile(home?: string): string {
  return path.join(agySharedConfigDir(home), 'hooks.json');
}

function helpersDir(home?: string): string {
  return path.join(agyHome(home), 'helpers');
}

function scriptFile(home?: string): string {
  return path.join(helpersDir(home), 'hook-handler.cjs');
}

/** 一个 hook 条目（`{type,command,timeout}`，captureHookGroup 的输出形）是 weave 的，当其命令指向 hook-handler 脚本。 */
export function groupIsWeave(group: unknown): boolean {
  if (!isPlainObject(group)) return false;
  const command = group['command'];
  return typeof command === 'string' && toPosix(command).includes(AGY_HOOK_HANDLER_MARKER);
}

/**
 * `hooks` 子图清掉 weave 采集组：用户组（IDE/GUI 写的）不动；事件清空删键；
 * 非数组形状属用户，原样保留。返回清扫后的新子图。
 */
export function sweepWeaveHookEvents(hooks: unknown): Record<string, unknown> {
  if (!isPlainObject(hooks)) return {};
  const out: Record<string, unknown> = {};
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) {
      out[event] = groups;
      continue;
    }
    const userGroups = groups.filter((g) => !groupIsWeave(g));
    if (userGroups.length > 0) out[event] = userGroups;
  }
  return out;
}

/**
 * 单事件的 weave 采集组（agy nested 形：`hooks.<Event> = [{type, command, timeout}]`）。
 * `command` 串恒定（脚本路径 + 固定超时）；无 async 概念，全同步。
 */
export function captureHookGroup(script: string): Array<Record<string, unknown>> {
  const command = `node "${toPosix(script)}"`;
  return [{ type: 'command', command, timeout: HOOK_TIMEOUT_SEC }];
}

/** hooks.json 里是否已有 weave 采集组（installed 判据）。 */
export function captureGroupsPresent(file: unknown): boolean {
  if (!isPlainObject(file)) return false;
  const hooks = file['hooks'];
  if (!isPlainObject(hooks)) return false;
  return Object.values(hooks).some((groups) => Array.isArray(groups) && groups.some(groupIsWeave));
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

/** 读 hooks.json；缺文件返回 {}；存在但不可解析/非对象抛错（无法合并进去就不碰）。 */
async function readHooksFile(file: string): Promise<Record<string, unknown>> {
  let raw: string;
  try {
    raw = await readFile(file, 'utf-8');
  } catch {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`agy hooks file is not parseable JSON: ${file}`);
  }
  if (!isPlainObject(parsed)) throw new Error(`agy hooks file is not a JSON object: ${file}`);
  return parsed;
}

async function writeHooksFile(file: string, doc: Record<string, unknown>): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(doc, null, 2) + '\n', 'utf-8');
}

export async function readUserCapture(deps: CaptureDeps = {}): Promise<CaptureState> {
  const home = deps.home;
  let doc: Record<string, unknown> = {};
  try {
    doc = await readHooksFile(hooksFile(home));
  } catch {
    doc = {};
  }
  return {
    installed: captureGroupsPresent(doc),
    helperPresent: await pathExists(scriptFile(home)),
  };
}

async function readScriptHealth(
  deps?: CaptureDeps & { projectPath?: string },
): Promise<CaptureScriptHealth> {
  const state = await readUserCapture({ home: deps?.home });
  const script = scriptFile(deps?.home);
  const present = await pathExists(script);
  let generatedVersion: string | null = null;
  if (present) {
    const m = /@version weave@([^\s*]+)/.exec((await readFile(script, 'utf-8').catch(() => '')) ?? '');
    if (m) generatedVersion = m[1]!;
  }
  return {
    source: state.installed ? 'user' : 'none',
    present,
    weaveOwned: generatedVersion !== null,
    generatedVersion,
    // 同一份 claude 通用脚本：无 PromptInboxSpec（messaging.promptInbox = null），
    // pane env 走通用 TERMINAL_LOCATOR_ENV_KEYS（脚本 terminalEnv() 恒上报）。
    reportsInbox: false,
    reportsPaneEnv: true,
  };
}

/**
 * user 档采集安装（幂等）：`<agy 家>/helpers/hook-handler.cjs` + 共享
 * `~/.gemini/config/hooks.json` 的 weave 组（weave 组清扫后并入，IDE/GUI 的
 * hooks 与用户其余键永不动）。
 */
export async function installUserCapture(deps: CaptureDeps & { version: string }): Promise<void> {
  const home = deps.home;
  const helpers = helpersDir(home);
  await mkdir(helpers, { recursive: true });
  const script = scriptFile(home);
  await writeFile(script, generateHookHandler(deps.version, 'antigravity'), 'utf-8');

  const file = hooksFile(home);
  const doc = await readHooksFile(file);
  const hooks = sweepWeaveHookEvents(doc['hooks']);
  for (const event of AGY_HOOK_EVENTS) {
    const prev = hooks[event];
    const group = captureHookGroup(script);
    hooks[event] = Array.isArray(prev)
      ? [...prev.filter((g) => !groupIsWeave(g)), ...group]
      : group;
  }
  doc['hooks'] = hooks;
  await writeHooksFile(file, doc);
}

/**
 * user 档采集停用（幂等）：清扫 hooks.json 的 weave 组 + 删脚本（带 weave 标记才删）。
 */
export async function uninstallUserCapture(deps: CaptureDeps = {}): Promise<void> {
  const home = deps.home;
  const file = hooksFile(home);
  try {
    const doc = await readHooksFile(file);
    const swept = sweepWeaveHookEvents(doc['hooks']);
    if (Object.keys(swept).length === 0) delete doc['hooks'];
    else doc['hooks'] = swept;
    await writeHooksFile(file, doc);
  } catch {
    // 缺/坏文件 = 已达目的
  }
  const script = scriptFile(home);
  const content = (await readFile(script, 'utf-8').catch(() => '')) ?? '';
  if (content.includes('@version weave@')) await unlink(script).catch(() => {});
}

/**
 * 项目档去重：agy 的 hooks 只有全局一面（`.agents/hooks.json` 工作区覆盖实测未
 * 验证），user 档接管时项目档无历史组可清——达目的即返回。
 */
export async function stripProjectCapture(_projectPath: string): Promise<void> {}

export const ANTIGRAVITY_CAPTURE: CaptureSurface = {
  harness: 'antigravity',
  readUserCapture: (deps) => readUserCapture(deps),
  installUserCapture: (deps) => installUserCapture(deps),
  uninstallUserCapture: (deps) => uninstallUserCapture(deps),
  stripProjectCapture,
  scriptHealth: (deps) => readScriptHealth(deps ?? {}),
};
