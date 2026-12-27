import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  DEFAULT_HOOKS,
  DEFAULT_MCP,
  isHarness,
  resolveComponents,
  type Harness,
  type HooksConfig,
  type InitComponents,
  type MCPConfig,
  type PlatformInfo,
  type Preset,
} from '@weavecode/core';
import {
  WEAVE_CONTENT_MARKER,
  generateInitFiles,
  detectPlatform,
  type InitFileContext,
  type InitGeneratedFile,
} from '@weavecode/harness';
import { gitClassify, type SyncClass } from './git-classify.js';
import { generateStatuslineScript } from '../statusline/generator.js';
import { readStatuslineConfig } from '../statusline/manager.js';
import { statuslineSurfaceFor } from '../surfaces.js';
import { projectHarnessIds } from '../daemon/project-harnesses.js';
import { WEAVE_VERSION } from '../version.js';

/**
 * init 生成物的漂移检测与自动落盘——`weave init` 写过的文件里，**不进 git 的**
 * 由同步域自动刷新（自愈），**会进 git 的**只报不写、dashboard 提醒用户去终端
 * 跑 `weave init`（保留「生成 + commit」流程）。
 *
 * 期望态不在此处拼：落点与内容全经 harness 的 `generateInitFiles`（与 init 落盘
 * 同一套生成器），statusline 那条走 statusline 模块自己的生成器与落点。本模块只
 * 做「盘上 vs 期望」的比对与按 git 归类分流。
 */

/**
 * 版本标记不参与漂移判定：`@version weave@<版本>` 每次发版都变，但它只说明
 * 「这份文件是 weave 写的」，不代表脚本行为变了——不剥掉的话，每升一版所有
 * 项目都会挂上「3 个初始化文件待更新」。写盘仍用完整内容（标记照写）。
 */
const VERSION_MARKERS = [
  /^\s*\*\s*@version weave@\S+\s*$/gm,
  /^\s*const WEAVE_VERSION = .*$/gm,
] as const;

function withoutVersionMarkers(text: string): string {
  return VERSION_MARKERS.reduce((out, re) => out.replace(re, ''), text);
}

export interface InitFileUpdate {
  /** 项目根相对路径（posix）。 */
  relPath: string;
  /** 该生成物所属 harness。 */
  harness: Harness;
  targetPath: string;
  /** 盘上缺失或内容与期望不同。 */
  outdated: boolean;
  /** 期望文件在盘上不存在（outdated 的子集，UI 用来报「文件缺失」）。 */
  missing: boolean;
  /** `auto` = 可代写自愈；`manual` = 会进 git，只报不写；null = 没漂移，未归类。 */
  syncClass: SyncClass | null;
  /** 期望全文；null = 判不出来（盘上不可合并等）→ 不写。 */
  expectedContent: string | null;
}

/** `.weave/config.yaml` 的解析结果（手写 k:v 行，对象值是 JSON 一行）。 */
export interface InitRuntime {
  initVersion: string | null;
  preset: Preset;
  harnesses: Harness[];
  components: InitComponents;
  hooks: HooksConfig;
  mcp: MCPConfig;
}

function parseConfigYaml(raw: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const line of raw.split('\n')) {
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    const value = line.slice(idx + 1).trim();
    if (!key) continue;
    try {
      out[key] = JSON.parse(value);
    } catch {
      out[key] = value;
    }
  }
  return out;
}

/**
 * 落档的 `hooks` 是权威集：init 每次都写全集，缺键 = 那批事件还没被 init 带进来
 * （新采集事件一律等重跑 `weave init`），不拿默认值顶回去——否则 `--hooks none`
 * 裁空的项目会在升级后悄悄长出新事件组。字段整个缺席才回落 DEFAULT_*（旧项目的
 * 「未裁剪」态，正是未加 `--hooks` 时 init 的取值）。
 */
function mergeHooks(raw: unknown): HooksConfig {
  if (typeof raw !== 'object' || raw === null) return DEFAULT_HOOKS;
  const stored = raw as Partial<HooksConfig>;
  const unsetOff = Object.fromEntries(
    (Object.keys(DEFAULT_HOOKS) as (keyof HooksConfig)[])
      .filter((k) => typeof DEFAULT_HOOKS[k] === 'boolean' && !(k in stored))
      .map((k) => [k, false]),
  ) as Partial<HooksConfig>;
  return { ...DEFAULT_HOOKS, ...unsetOff, ...stored };
}

/**
 * 读 init 落档的运行时配置。旧项目没有 `hooks`/`mcp`/`components` 字段——
 * 回落 DEFAULT_*（正是未加 `--hooks`/`--mcp` 时 init 的取值）。
 */
export async function readInitRuntime(projectPath: string): Promise<InitRuntime> {
  let raw: string;
  try {
    raw = await readFile(path.join(projectPath, '.weave', 'config.yaml'), 'utf-8');
  } catch {
    // 无 config.yaml 的项目（如超级代理仓，出厂物化不走 weave init）：
    // 版本戳在 `.weave/scaffold-version` 的 `initVersion:` 键里。
    let stamp: string;
    try {
      stamp = await readFile(path.join(projectPath, '.weave', 'scaffold-version'), 'utf-8');
    } catch {
      stamp = '';
    }
    raw = stamp;
  }
  const parsed = parseConfigYaml(raw);
  const preset = parsed['preset'];
  const components = parsed['components'];
  const hooks = parsed['hooks'];
  const mcp = parsed['mcp'];
  const harnesses = parsed['harnesses'];

  return {
    initVersion: typeof parsed['initVersion'] === 'string' ? parsed['initVersion'] : null,
    preset: preset === 'minimal' || preset === 'full' || preset === 'default' ? preset : 'default',
    harnesses: Array.isArray(harnesses) ? harnesses.filter(isHarness) : [],
    components: resolveComponents(
      preset === 'minimal' || preset === 'full' || preset === 'default' ? preset : 'default',
      typeof components === 'object' && components !== null
        ? (components as Partial<InitComponents>)
        : undefined,
    ),
    hooks: mergeHooks(hooks),
    mcp: { ...DEFAULT_MCP, ...(typeof mcp === 'object' && mcp !== null ? mcp : {}) },
  };
}

function platform(): PlatformInfo {
  return detectPlatform();
}

function contextFor(projectPath: string, runtime: InitRuntime): InitFileContext {
  return {
    projectPath,
    version: WEAVE_VERSION,
    platform: platform(),
    components: runtime.components,
    hooks: runtime.hooks,
    mcp: runtime.mcp,
  };
}

/**
 * statusline 那条：脚本落点与渲染器归项目已接入 harness 的 statusline 面
 * （claude = `.claude/helpers/`、agy = `.agents/helpers/`；无面的 harness 不产条目）。
 * 渲染器是同一份 claude 平移脚本（agy 载荷同构），配置源见 manager 的 global/custom 二分。
 */
async function statuslineEntries(
  projectPath: string,
  runtime: InitRuntime,
  harnesses: Harness[],
): Promise<Array<{ harness: Harness; entry: InitGeneratedFile }>> {
  if (!runtime.components.helpers) return [];
  const config = await readStatuslineConfig(projectPath);
  const entries: Array<{ harness: Harness; entry: InitGeneratedFile }> = [];
  for (const h of harnesses) {
    const surface = statuslineSurfaceFor(h);
    if (!surface) continue;
    entries.push({
      harness: h,
      entry: {
        relPath: surface.scriptRelPath,
        weaveMarker: WEAVE_CONTENT_MARKER,
        content: generateStatuslineScript(config),
      },
    });
  }
  return entries;
}

/** 盘上原文；缺失 = null。 */
async function readDisk(targetPath: string): Promise<string | null> {
  try {
    return await readFile(targetPath, 'utf-8');
  } catch {
    return null;
  }
}

/**
 * 一条生成物的期望全文。
 *
 * 整文件类（带 `weaveMarker`）：盘上是用户手写的同名文件（不含标记）→ 返回
 * null，永不碰；否则期望 = 生成内容。
 * merge 类：期望 = 把 weave 片段并进盘上原文；盘上不可解析 → null。
 */
function expectedFor(entry: InitGeneratedFile, onDisk: string | null): string | null {
  if (entry.merge) {
    if (onDisk === null) return entry.content;
    return entry.merge(onDisk, entry.content);
  }
  if (onDisk !== null && !onDisk.includes(entry.weaveMarker ?? WEAVE_CONTENT_MARKER)) {
    return null; // 用户手写：不是 drift，是「不归 weave 管」
  }
  return entry.content;
}

/** init 跑过没：`.weave/config.yaml` 在不在。没有就谈不上「生成物漂移」。 */
async function inited(projectPath: string): Promise<boolean> {
  try {
    await readFile(path.join(projectPath, '.weave', 'config.yaml'), 'utf-8');
    return true;
  } catch {
    return false;
  }
}

/** 一个项目的 init 生成物漂移清单（含全部条目，`outdated` 标注是否需同步）。 */
export async function detectInitFileUpdates(projectPath: string): Promise<InitFileUpdate[]> {
  if (!(await inited(projectPath))) return [];
  const runtime = await readInitRuntime(projectPath);
  const ctx = contextFor(projectPath, runtime);
  const harnesses: Harness[] =
    runtime.harnesses.length > 0 ? runtime.harnesses : await projectHarnessIds(projectPath);

  const entries: Array<{ harness: Harness; entry: InitGeneratedFile }> = [
    ...(await statuslineEntries(projectPath, runtime, harnesses)),
  ];
  for (const h of harnesses) {
    for (const entry of await generateInitFiles(h, ctx)) entries.push({ harness: h, entry });
  }

  const out: InitFileUpdate[] = [];
  for (const { harness, entry } of entries) {
    const targetPath = path.join(projectPath, ...entry.relPath.split('/'));
    const onDisk = await readDisk(targetPath);
    const expectedContent = expectedFor(entry, onDisk);
    out.push({
      relPath: entry.relPath,
      harness,
      targetPath,
      outdated:
        expectedContent !== null &&
        withoutVersionMarkers(expectedContent) !== withoutVersionMarkers(onDisk ?? ''),
      missing: onDisk === null,
      syncClass: null,
      expectedContent,
    });
  }

  // 只对真漂移的条目问 git：syncClass 的下游（available / needsInit / applyInitFile）
  // 一律先按 outdated 过滤，没漂移的行读到 null 也无从影响判断；而这些行本来每个也
  // 要一趟 git 子进程（实测每项目 ~150ms）。稳态（全项目无漂移）下这条把 60s 同步
  // 扫的 git 子进程从「项目数 × 2」降到 0。
  const drifted = out.filter((u) => u.outdated);
  const classify = await gitClassify(projectPath, drifted.map((u) => u.relPath));
  for (const u of drifted) u.syncClass = classify.classOf(u.relPath);
  return out;
}

/**
 * 落一条生成物——**只写 `auto` 归类的**（不进 git）；会进 git 的写下去会改掉用户
 * 正要 commit 的文件，一律拒绝。返回是否真的写了。
 */
export async function applyInitFile(update: InitFileUpdate): Promise<boolean> {
  if (update.syncClass !== 'auto') return false;
  if (!update.outdated || update.expectedContent === null) return false;
  await mkdir(path.dirname(update.targetPath), { recursive: true });
  await writeFile(update.targetPath, update.expectedContent, 'utf-8');
  return true;
}

/** 会进 git、因此只能提醒用户跑 `weave init` 的漂移条目。 */
export function needsInit(updates: readonly InitFileUpdate[]): boolean {
  return updates.some((u) => u.syncClass === 'manual' && u.outdated);
}

/** 语义版本数值比较（段数不等按 0 补齐、非数字段按 0）：`a < b`。 */
function versionLt(a: string, b: string): boolean {
  const pa = a.split('.').map((n) => Number.parseInt(n, 10));
  const pb = b.split('.').map((n) => Number.parseInt(n, 10));
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const va = Number.isFinite(pa[i]) ? pa[i]! : 0;
    const vb = Number.isFinite(pb[i]) ? pb[i]! : 0;
    if (va < vb) return true;
    if (va > vb) return false;
  }
  return false;
}

/** weave 运行态关键文件健康度：缺失的 config/token 会让 hook 静默停投。 */
export interface InitHealth {
  missing: string[];
}

export async function detectInitHealth(projectPath: string): Promise<InitHealth> {
  const missing: string[] = [];
  const exists = async (rel: string): Promise<boolean> => {
    try {
      await readFile(path.join(projectPath, ...rel.split('/')), 'utf-8');
      return true;
    } catch {
      return false;
    }
  };
  const hasConfig = await exists('.weave/config.yaml');
  const hasScaffold = await exists('.weave/scaffold-version');
  if (!hasConfig && !hasScaffold) missing.push('.weave/config.yaml');
  if (!(await exists('.weave/token'))) missing.push('.weave/token');
  return { missing };
}

export interface InitVersionLag {
  /** init 落档版本落后于当前 weave → 提醒重跑 `weave init`（生成物内容漂移之外的口径）。 */
  behind: boolean;
  /** `.weave/config.yaml` 的 `initVersion`；null = 无版本戳的极旧 init。 */
  initVersion: string | null;
}

/**
 * init 版本滞后检测：`.weave/config.yaml` 的 `initVersion` 落后于当前 weave 即提醒。
 * 与生成物漂移（detectInitFileUpdates）互补——托管块这类「进 git 且内容只在升级后
 * 变」的文件，旧版块与新版期望内容相同时漂移检测看不见（版本标记又被刻意剥掉），
 * 只有版本号能如实说「这份 init 是老版本写的」。
 */
export async function detectInitVersionLag(projectPath: string): Promise<InitVersionLag> {
  if (!(await inited(projectPath))) return { behind: false, initVersion: null };
  const runtime = await readInitRuntime(projectPath);
  return {
    behind: runtime.initVersion == null || versionLt(runtime.initVersion, WEAVE_VERSION),
    initVersion: runtime.initVersion,
  };
}
