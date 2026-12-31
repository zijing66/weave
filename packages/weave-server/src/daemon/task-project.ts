import { readFileSync } from 'node:fs';
import path from 'node:path';
import { getSuperagentRoot } from '../db/paths.js';
import type { ProjectRepository, ProjectRow } from '../repositories/projects.js';

/** 超级代理仓 `projects/<项目>/` 目录名（与 syncProjectDirs 物化口径同一实现）。 */
export function superagentRecordDirSlug(name: string, id: number): string {
  return name.replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '') || `project-${id}`;
}

export type TaskProjectResolution =
  | {
      ok: true;
      projectId: number;
      projectName: string;
      projectPath: string;
      reason: 'superagent-record' | 'superagent-repo' | 'project-path';
    }
  | {
      ok: false;
      reason: 'record-project-unmatched' | 'outside-projects' | 'superagent-missing';
      message: string;
    };

function relativeInside(root: string, target: string): string | null {
  const r = path.resolve(root);
  const t = path.resolve(target);
  const fold = (s: string): string => (process.platform === 'win32' ? s.toLowerCase() : s);
  if (fold(r) === fold(t)) return '';
  const prefix = r.endsWith(path.sep) ? r : r + path.sep;
  return fold(t.slice(0, prefix.length)) === fold(prefix) ? t.slice(prefix.length) : null;
}

function recordProjectOf(
  projects: ProjectRepository,
  saRoot: string,
  dirName: string,
): ProjectRow | null {
  const rows = projects.list();
  try {
    const id = Number(readFileSync(path.join(saRoot, 'projects', dirName, '.project-id'), 'utf-8').trim());
    const byMarker = Number.isInteger(id) ? rows.find((p) => p.id === id) : undefined;
    if (byMarker) return byMarker;
  } catch {
    /* 无 marker 走目录名匹配 */
  }
  const matches = rows.filter(
    (p) => !p.superagent && (p.name === dirName || superagentRecordDirSlug(p.name, p.id) === dirName),
  );
  return matches.length === 1 ? matches[0]! : null;
}

/**
 * 任务归属解析（唯一实现）：路径语义优先于「文件所在仓库」。
 * - 超级代理仓 `projects/<项目>/**` = 该 `<项目>` 项目的记录/测试/脚本层 → 归属 `<项目>`
 *   （目录名或 `.project-id` 对回注册项目；对不上时不猜 superagent，如实要求确认）；
 * - 超级代理仓其余路径（teams/playbooks/agents/state/仓根文件）→ superagent 自身维护；
 * - 其余路径按已注册项目根最长前缀归属。
 */
export function resolveTaskProject(
  projects: ProjectRepository,
  targetPath: string,
  opts?: { superagentRoot?: string },
): TaskProjectResolution {
  if (!path.isAbsolute(targetPath)) {
    return { ok: false, reason: 'outside-projects', message: 'Task path must be absolute' };
  }
  const saRoot = path.resolve(opts?.superagentRoot ?? getSuperagentRoot());
  const rel = relativeInside(saRoot, targetPath);
  if (rel !== null) {
    const segments = rel.split(/[\\/]+/).filter(Boolean);
    if (segments[0] === 'projects' && segments.length >= 2) {
      const dirName = segments[1]!;
      const row = recordProjectOf(projects, saRoot, dirName);
      if (row) {
        return {
          ok: true,
          projectId: row.id,
          projectName: row.name,
          projectPath: row.path,
          reason: 'superagent-record',
        };
      }
      return {
        ok: false,
        reason: 'record-project-unmatched',
        message: `Records dir "projects/${dirName}" does not match any registered project — confirm whether this is superagent repo maintenance`,
      };
    }
    const sa = projects.list().find((p) => p.superagent);
    if (sa) {
      return {
        ok: true,
        projectId: sa.id,
        projectName: sa.name,
        projectPath: sa.path,
        reason: 'superagent-repo',
      };
    }
    return { ok: false, reason: 'superagent-missing', message: 'Superagent project is not registered' };
  }
  let best: { row: ProjectRow; len: number } | null = null;
  for (const row of projects.list()) {
    if (row.archivedAt) continue;
    if (relativeInside(row.path, targetPath) === null) continue;
    const len = path.resolve(row.path).length;
    if (!best || len > best.len) best = { row, len };
  }
  if (best) {
    return {
      ok: true,
      projectId: best.row.id,
      projectName: best.row.name,
      projectPath: best.row.path,
      reason: 'project-path',
    };
  }
  return { ok: false, reason: 'outside-projects', message: 'Task path is not inside any registered project' };
}
