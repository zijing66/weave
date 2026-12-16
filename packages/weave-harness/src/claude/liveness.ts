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
}

/** 解析一个登记文件；坏输入 null。 */
export function parseClaudeSessionReg(jsonText: string): ClaudeSessionReg | null {
  let raw: unknown;
  try {
    raw = JSON.parse(jsonText);
  } catch {
    return null;
  }
  const reg = raw as { pid?: unknown; sessionId?: unknown; startedAt?: unknown };
  if (typeof reg?.pid !== 'number' || !Number.isInteger(reg.pid) || reg.pid < 0) return null;
  if (typeof reg.sessionId !== 'string' || !reg.sessionId) return null;
  return {
    pid: reg.pid,
    sessionId: reg.sessionId,
    ...(typeof reg.startedAt === 'number' ? { startedAt: reg.startedAt } : {}),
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
  const map = new LivenessMap();
  for (const name of names) {
    if (!/^\d+\.json$/.test(name)) continue;
    let text: string;
    try {
      text = readFileSync(join(target, name), 'utf8');
    } catch {
      continue;
    }
    const reg = parseClaudeSessionReg(text);
    if (!reg) continue;
    // 同一会话可能有多行登记（Web 终端 + 外部终端双开）：任一活即算活。
    if (pidAlive(reg.pid)) map.set(reg.sessionId, true);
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
  const entries = new Map<string, Array<{ pid: number; startedAt: number }>>();
  for (const name of names) {
    if (!/^\d+\.json$/.test(name)) continue;
    let text: string;
    try {
      text = readFileSync(join(target, name), 'utf8');
    } catch {
      continue;
    }
    const reg = parseClaudeSessionReg(text);
    if (!reg || !pidAlive(reg.pid)) continue;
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
