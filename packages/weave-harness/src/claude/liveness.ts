import { spawn } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { LivenessSurface } from '../driver.js';
import { CLAUDE_REG_GRACE_MS, LivenessMap, pidAliveOf } from '../shared/liveness.js';

export { CLAUDE_REG_GRACE_MS, LivenessMap, pidAliveOf };

/**
 * claude 会话存活判定：claude 自己维护 `~/.claude/sessions/<pid>.json`
 * 注册表（会话活动期持续刷新，进程死即停），sessionId↔pid 零埋点可得。
 * 判据 = 注册表存在 + `kill(pid, 0)`。pid 复用的残留误差（claude 死后
 * pid 被别的进程复用 → 误判活）用注册表里的 procStart 复核需要
 * WMI/NAPI 取进程启动时间，开销不值——留作已知残差。
 *
 * **读挂 ≠ 没装**：`claudeLivenessById` 的结果带 `readable` 位——目录
 * readdir 失败（权限/占用/瞬时抖动）时兜底「查无登记 → 判死」整拍失效
 * （当未知），下一拍自愈；只有「目录读得到但确实查无此登记」才走兜底。
 * 没有这一位，一次读挂会让所有过豁免窗的 claude 会话同拍集体「已终止」
 * （2026-11-09 晚实机：过夜 TUI 全显已停止、进程从未退出）。
 */

/** 注册表一行（只取判活相关字段）。 */
export interface ClaudeSessionReg {
  pid: number;
  sessionId: string;
  /** 宿主起进程的时刻（ms epoch）；双开挤掉闸按它定先来后到。 */
  startedAt?: number;
  /** 进程创建时间（Windows FILETIME ticks），用于识别 PID 被复用。 */
  procStart?: string;
}

/** 解析一个登记文件；坏输入 null。 */
export function parseClaudeSessionReg(jsonText: string): ClaudeSessionReg | null {
  let raw: unknown;
  try {
    raw = JSON.parse(jsonText);
  } catch {
    return null;
  }
  const reg = raw as { pid?: unknown; sessionId?: unknown; startedAt?: unknown; procStart?: unknown };
  if (typeof reg?.pid !== 'number' || !Number.isInteger(reg.pid) || reg.pid < 0) return null;
  if (typeof reg.sessionId !== 'string' || !reg.sessionId) return null;
  const procStart =
    typeof reg.procStart === 'string' && reg.procStart
      ? reg.procStart
      : typeof reg.procStart === 'number' && Number.isFinite(reg.procStart)
        ? String(reg.procStart)
        : undefined;
  return {
    pid: reg.pid,
    sessionId: reg.sessionId,
    ...(typeof reg.startedAt === 'number' ? { startedAt: reg.startedAt } : {}),
    ...(procStart ? { procStart } : {}),
  };
}

/** signal 0 探活：ESRCH = 进程不在；EPERM 等 = 存在但无权，按活算。 */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/** 进程创建时间快照：pid → StartTime FILETIME；同一拍查得到才可比。 */
interface ProcStartSnapshot {
  at: number;
  /** 探针成功才可信；失败保留旧快照，不据此判死。 */
  ok: boolean;
  seen: Map<number, string>;
}

const PROC_START_TTL_MS = 15_000;
let procStartSnapshot: ProcStartSnapshot | null = null;
let procStartProbe: Promise<void> | null = null;
let procStartProbeImpl: ((pids: number[]) => Promise<Map<number, string> | null>) | null = null;

function probeProcStartWindows(pids: number[]): Promise<Map<number, string> | null> {
  if (process.platform !== 'win32' || pids.length === 0) return Promise.resolve(null);
  const script =
    "$ErrorActionPreference='SilentlyContinue';" +
    `Get-Process -Id ${pids.join(',')} | ForEach-Object {` +
    'try { "$($_.Id) $($_.StartTime.ToFileTime())" } catch {} }';
  return new Promise((resolve) => {
    let out = '';
    let settled = false;
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true },
    );
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      resolve(null);
    }, 4000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d: string) => {
      out += d;
    });
    child.on('error', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(null);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) {
        resolve(null);
        return;
      }
      const seen = new Map<number, string>();
      for (const line of out.split(/\r?\n/)) {
        const m = line.trim().match(/^(\d+)\s+(\d+)$/);
        if (m) seen.set(Number(m[1]), m[2]!);
      }
      resolve(seen);
    });
  });
}

function refreshProcStartSnapshot(pids: number[]): Promise<void> {
  if (procStartProbe) return procStartProbe;
  const impl = procStartProbeImpl ?? probeProcStartWindows;
  procStartProbe = impl(pids)
    .then((seen) => {
      if (seen) procStartSnapshot = { at: Date.now(), ok: true, seen };
    })
    .catch(() => {})
    .finally(() => {
      procStartProbe = null;
    });
  return procStartProbe;
}

/**
 * 注册表登记是否仍指向同一个进程：procStart 命中则对进程启动时间，不匹配
 * 即判死（PID 被复用）；探针缺席/不可用/pid 不在快照里回落 kill 0。
 */
function regPidAlive(reg: ClaudeSessionReg, now = Date.now()): boolean {
  if (!pidAlive(reg.pid)) return false;
  if (!reg.procStart) return true;
  const snap = procStartSnapshot;
  if (!snap || !snap.ok || now - snap.at > PROC_START_TTL_MS) return true;
  const actual = snap.seen.get(reg.pid);
  if (actual === undefined) return true;
  return actual === reg.procStart;
}

function ensureProcStartFresh(pids: number[]): void {
  if (process.platform !== 'win32' || pids.length === 0 || procStartProbeImpl) return;
  const snap = procStartSnapshot;
  if (snap && Date.now() - snap.at < PROC_START_TTL_MS) return;
  if (procStartProbe) return;
  void refreshProcStartSnapshot(pids);
}

/** 测试注入：替换进程启动时间探针（null 复原）；返回当前快照清空。 */
export function setClaudeProcStartProbeForTest(
  impl: ((pids: number[]) => Promise<Map<number, string> | null>) | null,
): void {
  procStartProbeImpl = impl;
  procStartSnapshot = null;
  procStartProbe = null;
}

/** 测试注入：直接写入快照（模拟一次成功的探针）。 */
export function setClaudeProcStartSnapshotForTest(
  seen: Map<number, string> | null,
  at = Date.now(),
): void {
  procStartSnapshot = seen ? { at, ok: true, seen } : null;
}

/**
 * sessionId → 是否活着 的映射。只覆盖注册表里有登记的（claude 会话）；
 * 查无登记走 `pidAliveOf` 的豁免窗三态（shared/liveness）。
 * 目录读不到分两种：路径不存在（claude 没装过）= 可靠空图；readdir 失败
 * （权限/占用/瞬时抖动）= `readable:false`，兜底判死整拍降级为未知。
 */
export function claudeLivenessById(dir: string | null = null): LivenessMap {
  const target = dir ?? defaultClaudeSessionsDir();
  if (!target) return new LivenessMap();
  let names: string[];
  try {
    names = readdirSync(target);
  } catch (e) {
    // ENOENT = 目录还没建（claude 没装/没跑过）——可靠空图，兜底照常
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return new LivenessMap();
    return new LivenessMap([], false);
  }
  const regs: ClaudeSessionReg[] = [];
  for (const name of names) {
    if (!/^\d+\.json$/.test(name)) continue;
    let text: string;
    try {
      text = readFileSync(join(target, name), 'utf8');
    } catch {
      continue;
    }
    const reg = parseClaudeSessionReg(text);
    if (reg) regs.push(reg);
  }
  ensureProcStartFresh(regs.map((r) => r.pid));
  const map = new LivenessMap();
  for (const reg of regs) {
    // 同一会话可能有多行登记（Web 终端 + 外部终端双开）：任一活即算活。
    if (regPidAlive(reg)) map.set(reg.sessionId, true);
    else if (!map.has(reg.sessionId)) map.set(reg.sessionId, false);
  }
  return map;
}

/**
 * 同一会话的全部活实例 pid（双开检测）：注册表里同一 sessionId 的多行登记各自
 * kill 0，只回活着的，**按 startedAt 升序**（先来在前）——消费方 = server 的
 * `/sessions` 行（`liveInstances`）与 open-terminal 的防双开挤掉闸（新起的
 * 实例挤掉先起的）。缺 startedAt 的旧行排最前（当最老的让位者）。
 */
export function claudeLiveInstances(dir: string | null = null): Map<string, number[]> {
  const target = dir ?? defaultClaudeSessionsDir();
  const out = new Map<string, number[]>();
  if (!target) return out;
  let names: string[];
  try {
    names = readdirSync(target);
  } catch {
    return out; // 读挂 = 空图（消费方按「查不到」处理，不告警）
  }
  const regs: ClaudeSessionReg[] = [];
  for (const name of names) {
    if (!/^\d+\.json$/.test(name)) continue;
    let text: string;
    try {
      text = readFileSync(join(target, name), 'utf8');
    } catch {
      continue;
    }
    const reg = parseClaudeSessionReg(text);
    if (reg) regs.push(reg);
  }
  ensureProcStartFresh(regs.map((r) => r.pid));
  const entries = new Map<string, Array<{ pid: number; startedAt: number }>>();
  for (const reg of regs) {
    if (!regPidAlive(reg)) continue;
    const entry = { pid: reg.pid, startedAt: reg.startedAt ?? 0 };
    const list = entries.get(reg.sessionId);
    if (list) list.push(entry);
    else entries.set(reg.sessionId, [entry]);
  }
  for (const [id, list] of entries) {
    list.sort((a, b) => a.startedAt - b.startedAt);
    out.set(id, list.map((e) => e.pid));
  }
  return out;
}

function defaultClaudeSessionsDir(): string | null {
  const home = process.platform === 'win32' ? process.env.USERPROFILE : process.env.HOME;
  return home ? join(home, '.claude', 'sessions') : null;
}

/**
 * claude 的存活面：注册表 + kill 0 全同步（零 spawn），`alive` 直接现算。
 * 只回注册表里有登记的条目——查无登记的 claude 会话走 `pidAliveOf` 的
 * 豁免窗三态（那是消费方的合成判据，surface 只答「登记怎么说」）。
 */
export const CLAUDE_LIVENESS: LivenessSurface = {
  harness: 'claude',
  async alive(ids) {
    const target = defaultClaudeSessionsDir();
    if (target) {
      try {
        const regPids: number[] = [];
        for (const name of readdirSync(target)) {
          if (!/^\d+\.json$/.test(name)) continue;
          try {
            const reg = parseClaudeSessionReg(readFileSync(join(target, name), 'utf8'));
            if (reg?.procStart) regPids.push(reg.pid);
          } catch {}
        }
        const snap = procStartSnapshot;
        if (regPids.length > 0 && (!snap || Date.now() - snap.at >= PROC_START_TTL_MS)) {
          const impl = procStartProbeImpl ?? probeProcStartWindows;
          const seen = await impl(regPids);
          if (seen) procStartSnapshot = { at: Date.now(), ok: true, seen };
        }
      } catch {}
    }
    return aliveFiltered(claudeLivenessById(), ids);
  },
  aliveSync(ids) {
    return aliveFiltered(claudeLivenessById(), ids);
  },
  instances(ids) {
    const all = claudeLiveInstances();
    if (!ids) return all;
    const out = new Map<string, number[]>();
    for (const id of ids) {
      const pids = all.get(id);
      if (pids) out.set(id, pids);
    }
    return out;
  },
  pidOfEnv(env) {
    const pid = Number(env['CLAUDE_PID']);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  },
};

/** alive/aliveSync 共用的过滤半边。 */
function aliveFiltered(map: LivenessMap, ids?: readonly string[]): LivenessMap {
  if (map.readable === false) return map; // 读挂：整拍不判（空图会骗兜底判死）
  if (!ids) return map;
  const out = new LivenessMap();
  for (const id of ids) {
    const v = map.get(id);
    if (v !== undefined) out.set(id, v);
  }
  return out;
}
