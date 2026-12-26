import { statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ServerResponse } from 'node:http';
import { isHarness, type Harness } from '@weavecode/core';
import type { WeaveServerDeps } from '../../server.js';
import { sendJson } from '../../http.js';
import type { ProjectRow } from '../../../repositories/projects.js';

/**
 * 会话洞察域共用上下文：会话归属闸、harness 归属、路径定基与解析。
 */

/** 会话 → 项目：判定不过就写好响应并返回 null。
 *  未建档占位会话（懒建档宿主，sessionId = instanceId）库行查不到——经
 *  `unboundInstanceOf` 解析（与投递器同一闸）：活实例即会话，projectId 从实例账取。
 *  此闸是全部 `/sessions/:id/*` 读端点的唯一会话归属判定，改这里一处即全修。 */
export function projectOfSession(
  res: ServerResponse,
  deps: WeaveServerDeps,
  sessionId: string,
): ProjectRow | null {
  if (!deps.hookSessions || !deps.hookEvents) {
    sendJson(res, 503, { error: 'Hooks subsystem unavailable' });
    return null;
  }
  const session = deps.hookSessions.getBySessionId(sessionId);
  let projectId = session?.projectId ?? null;
  if (!session) {
    const unbound = deps.unboundInstanceOf?.(sessionId) ?? null;
    if (!unbound) {
      sendJson(res, 404, { error: 'Session not found' });
      return null;
    }
    projectId = unbound.projectId;
  }
  if (projectId == null) {
    sendJson(res, 400, { error: 'Session is not bound to a project' });
    return null;
  }
  const project = deps.projects.getById(projectId);
  if (!project) {
    sendJson(res, 404, { error: 'Project not found' });
    return null;
  }
  return project;
}

/** harness 归属 = 最新事件的 source（与 open-terminal / 投递器同口径）；
 *  占位会话无事件——从实例账取（与 projectOfSession 的 unbound 同源）。 */
export async function latestHarnessOf(
  deps: WeaveServerDeps,
  sessionId: string,
): Promise<Harness | null> {
  const src = deps.dbReads
    ? (await deps.dbReads.latestBySession(sessionId))?.source
    : deps.hookEvents?.listBySession(sessionId, 1).at(-1)?.source;
  if (isHarness(src)) return src;
  return deps.unboundInstanceOf?.(sessionId)?.harness ?? null;
}

/** `~/` 前缀按本机家目录展开（气泡里模型常写 `~/.codex/...`；跨平台 homedir）。 */
export function expandHome(p: string): string {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(os.homedir(), p.slice(2));
  return p;
}

/** 会话 cwd：最近事件的 payload.cwd（模型报相对路径时它正站在那里），缺失回落项目根。 */
export async function sessionCwdOf(
  deps: WeaveServerDeps,
  sessionId: string,
  project: ProjectRow,
): Promise<string> {
  const rows = deps.dbReads
    ? await deps.dbReads.listBySession(sessionId, 8)
    : (deps.hookEvents?.listBySession(sessionId, 8) ?? []);
  for (const row of rows) {
    try {
      const p = JSON.parse(row.payload) as { cwd?: unknown };
      if (typeof p.cwd === 'string' && p.cwd.trim()) return p.cwd;
    } catch {
      // 坏行跳过
    }
  }
  return project.path;
}

/**
 * 相对路径定基候选（按优先级）：本会话 cwd 祖先链 → 本项目根 → 其他已登记项目的
 * 根及其祖先。气泡里的路径可能引自别的工作区（2026-11-30 实测 `temp/ota-...` 的
 * 相对基准是另一项目的上级目录，本会话自己的祖先链够不着）；同一目录只留第一次
 * 出现的位置。
 */
export async function pathBases(
  deps: WeaveServerDeps,
  sessionId: string,
  project: ProjectRow,
): Promise<string[]> {
  const roots = [await sessionCwdOf(deps, sessionId, project), project.path];
  for (const p of deps.projects.list()) if (p.id !== project.id) roots.push(p.path);
  const out: string[] = [];
  for (const root of roots) {
    for (let dir = root, i = 0; i < 12; i++) {
      if (!out.includes(dir)) out.push(dir);
      const up = path.dirname(dir);
      if (up === dir) break;
      dir = up;
    }
  }
  return out;
}

/**
 * 相对路径逐档 stat，**第一个存在的**为准（只按 cwd 一处定基会 404——模型/引用
 * 常把相对路径写在更上层的仓库根上）；绝对路径与 `~` 按自身，不猜。全都不存在
 * 时回落第一档，由调用方如实 404。
 */
export function resolveSessionPath(raw: string, bases: string[]): string {
  const rel = expandHome(raw.trim());
  if (path.isAbsolute(rel)) return path.normalize(rel);
  for (const base of bases) {
    const abs = path.resolve(base, rel);
    try {
      statSync(abs);
      return abs;
    } catch {
      // 候选不存在，继续
    }
  }
  return path.resolve(bases[0] ?? os.homedir(), rel);
}

/** 路径原文及正反斜杠/家目录变体（项目外文件预览的证据闸用）。 */
export function sessionPathVariants(rel: string, abs: string): string[] {
  const variants = new Set<string>([rel, rel.replace(/\\/g, '/'), rel.replace(/\//g, '\\'), abs, abs.replace(/\\/g, '/')]);
  const home = os.homedir();
  if (abs.toLowerCase().startsWith(home.toLowerCase())) {
    const homeForm = '~' + abs.slice(home.length);
    variants.add(homeForm);
    variants.add(homeForm.replace(/\\/g, '/'));
  }
  return [...variants].filter((v) => v.length > 0);
}
