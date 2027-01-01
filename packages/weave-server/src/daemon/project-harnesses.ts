import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { HARNESS_KEYS, isHarness, type Harness } from '@weavecode/core';
import type { HarnessRegistry, SessionCardTiming } from '@weavecode/harness';
import { isVersionAtLeast } from '../hooks/toolkit.js';

/**
 * 项目「已接入的 harness」的**唯一权威事实 = init 选择结果**：`weave init` 把用户
 * 选的 harness 列表写进 `.weave/config.yaml` 的 `harnesses`（JSON 数组，与
 * `init/executor.ts` 同一处生成）。
 *
 * 为什么不用 Detector 的 marker 探测：init 恒建 `AGENTS.md → CLAUDE.md` 链接，codex
 * 探测器（marker = `AGENTS.md`）对任何 weave 项目都假阳性。探测答的是「目录结构像不像」，
 * 这里问的是「用户 init 时装了什么」。
 *
 * 老项目 / 未 weave 化的项目没有该字段：回落注册表首个（起会话的既有默认，不写死名字）。
 *
 * 「这个项目该不该采某个 harness 的日志」也走它（拉取式采集的 cwd 白名单来源）。
 */
export async function projectHarnessIds(projectPath: string): Promise<Harness[]> {
  return (await readRecordedHarnessIds(projectPath)) ?? [HARNESS_KEYS[0]!];
}

/** 同步形（SnapshotRefresher 的探测是同步钩子）；解析规则与异步形同一处。 */
export function projectHarnessIdsSync(projectPath: string): Harness[] {
  return readRecordedHarnessIdsSync(projectPath) ?? [HARNESS_KEYS[0]!];
}

async function readRecordedHarnessIds(projectPath: string): Promise<Harness[] | null> {
  let raw: string;
  try {
    raw = await readFile(path.join(projectPath, '.weave', 'config.yaml'), 'utf-8');
  } catch {
    return null;
  }
  return recordedHarnessIdsOf(raw);
}

function readRecordedHarnessIdsSync(projectPath: string): Harness[] | null {
  let raw: string;
  try {
    raw = readFileSync(path.join(projectPath, '.weave', 'config.yaml'), 'utf-8');
  } catch {
    return null;
  }
  return recordedHarnessIdsOf(raw);
}

/** config.yaml 里 init 落档的清单（缺档 / 无该字段 / 值非法 = null，调用方自决回落）。 */
function recordedHarnessIdsOf(raw: string): Harness[] | null {
  const line = raw.split('\n').find((l) => l.startsWith('harnesses:'));
  if (!line) return null;
  try {
    const parsed = JSON.parse(line.slice(line.indexOf(':') + 1).trim()) as unknown;
    const ids = Array.isArray(parsed) ? parsed.filter(isHarness) : [];
    return ids.length > 0 ? ids : null;
  } catch {
    return null;
  }
}

/** 请求里的 harness 字段归一：只认 `harness`，非法给固定文案。 */
export function harnessParamOf(input: {
  harness?: unknown;
}): { ok: true; harness: Harness | undefined } | { ok: false; error: string } {
  const v = input.harness;
  if (v === undefined || v === null || v === '') return { ok: true, harness: undefined };
  if (!isHarness(v)) return { ok: false, error: 'Invalid "harness"' };
  return { ok: true, harness: v };
}

/** 查询参数 `?harness=` 的可选读：缺省 undefined，非法 → 固定 400 文案。 */
export function harnessQueryOf(
  params: URLSearchParams,
): { ok: true; harness: Harness | undefined } | { ok: false; error: string } {
  const raw = params.get('harness');
  if (raw === null || raw === '') return { ok: true, harness: undefined };
  if (!isHarness(raw)) return { ok: false, error: 'Invalid "harness"' };
  return { ok: true, harness: raw };
}

export type HarnessResolution =
  | { ok: true; harness: Harness }
  | { ok: false; status: 400 | 409; error: string };

/**
 * 单 harness 操作的上下文解析：显式给出须已接入项目（409）；缺省按项目已接入
 * harness 派生（唯一才取，多个 → 400）；无项目路径（user 档全局面）时须显式。
 */
export async function resolveProjectHarness(
  projectPath: string | null,
  requested: Harness | undefined,
): Promise<HarnessResolution> {
  if (projectPath === null) {
    return requested
      ? { ok: true, harness: requested }
      : { ok: false, status: 400, error: 'Missing harness context' };
  }
  const ids = await projectHarnessIds(projectPath);
  if (requested) {
    if (!ids.includes(requested)) {
      return {
        ok: false,
        status: 409,
        error: `Harness "${requested}" is not enabled for this project`,
      };
    }
    return { ok: true, harness: requested };
  }
  if (ids.length === 1) return { ok: true, harness: ids[0]! };
  return { ok: false, status: 400, error: 'Missing harness context' };
}

/** 多 harness 端点（如 statusline）：缺省 = 项目已接入全量；给出须已接入（409）。 */
export async function resolveProjectHarnesses(
  projectPath: string,
  requested: Harness | undefined,
): Promise<
  { ok: true; harnesses: Harness[] } | { ok: false; status: 400 | 409; error: string }
> {
  const ids = await projectHarnessIds(projectPath);
  if (requested) {
    if (!ids.includes(requested)) {
      return {
        ok: false,
        status: 409,
        error: `Harness "${requested}" is not enabled for this project`,
      };
    }
    return { ok: true, harnesses: [requested] };
  }
  return { ok: true, harnesses: ids };
}

/** 项目行 / 新建会话共用的一个已接入 harness。 */
export interface ProjectHarness {
  id: Harness;
  /** true = 该 harness 有 resume 槽的裸 bin、且宿主版本够（`resume.minVersion`），
   *  可「新建会话」；false 只出现在项目卡标签与新建会话弹层的置灰行里。 */
  canStartSession: boolean;
  /** 探到的宿主版本（只有设了 `minVersion` 的 harness 才探；探不到 = null）。 */
  version?: string | null;
  /** resume 槽的版本下限（UI 据此说明为什么置灰）。 */
  minVersion?: string;
  /** true = 项目无 init 落档，本行来自注册表回落（起会话可用，但不是「已接入」事实，
   *  初始化弹窗与项目卡标签不当作已接入展示）。 */
  inferred?: boolean;
  /** 新会话卡片何时出现（resume 槽的 `cardAt` 声明；不带 = 起手即有身份）。`first-turn` =
   *  新建后先以启动条目（未建档实例）进列表，首条消息后由真卡片接替——web 据此
   *  决定启动条目进不进列表，不认 harness 名。 */
  cardAt?: SessionCardTiming;
}

const VERSION_TTL_MS = 600_000;
/** 探不到（null）的负缓存：别让列表每次请求都重起一个注定失败的子进程。 */
const NEGATIVE_TTL_MS = 45_000;

interface BinVersionEntry {
  /** 上次落定探测的时刻；0 = 还在探、没有旧值。 */
  at: number;
  value: string | null;
  pending?: Promise<string | null>;
}

/** bin → 最近一次落定的版本（含在飞 promise）：列表逐项目并发取版本时共用一次
 *  spawn，不按项目数起一串子进程。 */
const versionCache = new Map<string, BinVersionEntry>();

/** `<bin> --version` 的首个 semver；探不到 null（win32 上 npm shim 是 .cmd，须走 shell）。 */
export function probeBinVersion(bin: string): Promise<string | null> {
  return new Promise<string | null>((resolve) => {
    let out = '';
    const child =
      process.platform === 'win32'
        ? spawn(`${bin} --version`, { windowsHide: true, shell: true, stdio: ['ignore', 'pipe', 'pipe'] })
        : spawn(bin, ['--version'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve(null);
    }, 5000);
    child.stdout?.on('data', (d: Buffer) => (out += d.toString()));
    child.on('error', () => {
      clearTimeout(timer);
      resolve(null);
    });
    child.on('close', () => {
      clearTimeout(timer);
      const m = /(\d+\.\d+\.\d+)/.exec(out);
      resolve(m ? m[1]! : null);
    });
  });
}

function ttlOf(value: string | null): number {
  return value === null ? NEGATIVE_TTL_MS : VERSION_TTL_MS;
}

/** 安装/升级后清掉缓存版本，下一次探测拿到新值。 */
export function invalidateBinVersion(bin: string): void {
  versionCache.delete(bin);
}

function probeAndStore(bin: string): Promise<string | null> {
  const cached = versionCache.get(bin);
  if (cached?.pending) return cached.pending;
  const pending = probeBinVersion(bin).then((v) => {
    versionCache.set(bin, { at: Date.now(), value: v });
    return v;
  });
  versionCache.set(bin, { at: cached?.at ?? 0, value: cached?.value ?? null, pending });
  return pending;
}

function detectBinVersion(bin: string): Promise<string | null> {
  const cached = versionCache.get(bin);
  if (cached?.pending) return cached.pending;
  if (cached && Date.now() - cached.at < ttlOf(cached.value)) return Promise.resolve(cached.value);
  return probeAndStore(bin);
}

/** daemon 启动后台预热：把注册表里设了 `minVersion` 的 bin 版本先探一遍，
 *  首个 `GET /projects` 就不用等子进程。 */
export function warmHarnessVersions(registry?: HarnessRegistry): void {
  if (!registry) return;
  for (const d of registry.all()) {
    const bin = d.resume?.bin;
    if (bin && d.resume?.minVersion) void detectBinVersion(bin);
  }
}

export interface BinVersionPeek {
  version: string | null;
  /** 有落定过的旧值（哪怕过期）；false = 从未探到过，只能乐观放行。 */
  known: boolean;
  /** 需要后台刷新时给出这次探测的 promise。 */
  refresh: Promise<string | null> | null;
}

/** 列表用的非阻塞读：新鲜缓存直接用；过期给旧值并后台刷新；没缓存乐观放行 + 后台探。 */
function peekBinVersion(bin: string): BinVersionPeek {
  const cached = versionCache.get(bin);
  if (cached?.pending) {
    return { version: cached.at > 0 ? cached.value : null, known: cached.at > 0, refresh: cached.pending };
  }
  if (cached && Date.now() - cached.at < ttlOf(cached.value)) {
    return { version: cached.value, known: true, refresh: null };
  }
  return {
    version: cached ? cached.value : null,
    known: cached != null,
    refresh: probeAndStore(bin),
  };
}

function versionGate(version: string | null, minVersion: string): boolean {
  const min = minVersion.split('.').map((n) => Number.parseInt(n, 10));
  // 探不到版本不拦（与 mod 版本闸同口径：拿不到就放行，低误报优先）。
  return version === null || isVersionAtLeast(version, min);
}

function decorateRows(
  rows: Array<{ id: Harness; canStartSession: boolean; version?: string | null; minVersion?: string }>,
  registry: HarnessRegistry | undefined,
  inferred: boolean,
): ProjectHarness[] {
  const timed = rows.map((r) => {
    const cardAt = registry?.get(r.id)?.resume?.cardAt;
    return cardAt === undefined ? r : { ...r, cardAt };
  });
  return inferred ? timed.map((r) => ({ ...r, inferred: true })) : timed;
}

/** 项目的已接入 harness（init 选择结果）+ 各自能否起交互会话（注册表现状）。 */
export async function projectHarnesses(
  projectPath: string,
  registry?: HarnessRegistry,
  /** 版本探测（测试注入；缺省真跑 `<bin> --version`）。 */
  versionOf: (bin: string) => Promise<string | null> = detectBinVersion,
): Promise<ProjectHarness[]> {
  const recorded = await readRecordedHarnessIds(projectPath);
  const ids = recorded ?? [HARNESS_KEYS[0]!];
  const rows = await Promise.all(
    ids.map(async (id) => {
      const spec = registry?.get(id)?.resume;
      if (!spec?.bin) return { id, canStartSession: false };
      if (!spec.minVersion) return { id, canStartSession: true };
      const version = await versionOf(spec.bin);
      const ok = versionGate(version, spec.minVersion);
      return { id, canStartSession: ok, version, minVersion: spec.minVersion };
    }),
  );
  return decorateRows(rows, registry, recorded === null);
}

/** 列表/归档面用的非阻塞形：不 await 子进程，缓存过期给旧值并后台刷新，
 *  刷新结果与展示值不同时调 `onRefresh`（调用方据此 emit `projects` 失效帧）。 */
export async function projectHarnessesPeek(
  projectPath: string,
  registry?: HarnessRegistry,
  onRefresh?: () => void,
  /** 版本缓存读（测试注入；缺省见 `peekBinVersion`）。 */
  peekOf: (bin: string) => BinVersionPeek = peekBinVersion,
): Promise<ProjectHarness[]> {
  const recorded = await readRecordedHarnessIds(projectPath);
  const ids = recorded ?? [HARNESS_KEYS[0]!];
  const rows = await Promise.all(
    ids.map(async (id) => {
      const spec = registry?.get(id)?.resume;
      if (!spec?.bin) return { id, canStartSession: false };
      if (!spec.minVersion) return { id, canStartSession: true };
      const peek = peekOf(spec.bin);
      const shown = peek.known ? peek.version : null;
      const ok = versionGate(shown, spec.minVersion);
      if (peek.refresh) {
        void peek.refresh.then((v) => {
          if (!peek.known || v !== shown) onRefresh?.();
        });
      }
      return { id, canStartSession: ok, version: shown, minVersion: spec.minVersion };
    }),
  );
  return decorateRows(rows, registry, recorded === null);
}

/** 项目行补上 `harnesses` 字段（项目列表 / 归档面）——项目卡标签与新建会话的
 *  harness 选项同源，不给 web 第二处取数。 */
export async function withProjectHarnesses<T extends { path: string }>(
  rows: T[],
  registry?: HarnessRegistry,
  /** 版本探测（测试注入；缺省见 `projectHarnesses`）。 */
  versionOf?: (bin: string) => Promise<string | null>,
): Promise<(T & { harnesses: ProjectHarness[] })[]> {
  return Promise.all(
    rows.map(async (row) => ({
      ...row,
      harnesses: await projectHarnesses(row.path, registry, versionOf),
    })),
  );
}

/** 非阻塞形（列表 / 归档面）：见 `projectHarnessesPeek`。 */
export async function withProjectHarnessesPeek<T extends { path: string }>(
  rows: T[],
  registry?: HarnessRegistry,
  onRefresh?: () => void,
): Promise<(T & { harnesses: ProjectHarness[] })[]> {
  return Promise.all(
    rows.map(async (row) => ({
      ...row,
      harnesses: await projectHarnessesPeek(row.path, registry, onRefresh),
    })),
  );
}
