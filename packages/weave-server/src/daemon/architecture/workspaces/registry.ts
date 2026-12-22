import type { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { hooksRoot } from '../../../hooks/mirror.js';
import { readWorktreeRegistry } from '../../worktree/registry.js';

export interface WorkspaceInfo {
  workspaceId: string;
  kind: 'baseline' | 'session-worktree';
  adminName: string | null;
  sessionId: string | null;
  canonicalPath: string;
  branch: string | null;
  state: string;
  createdAt: string;
  lastIndexedAt: string | null;
}

export function reconcileProjectWorkspaces(
  db: DatabaseSync,
  projectId: number,
  projectRoot: string,
  hooksDir: string = hooksRoot(),
): void {
  const now = new Date().toISOString();
  const canonicalProject = path.resolve(projectRoot).split(path.sep).join('/');
  db.prepare(
    `INSERT INTO workspaces (workspace_id, project_id, kind, canonical_path, state, dirty, created_at, last_seen_at)
     VALUES ('baseline', ?, 'baseline', ?, 'active', 1, ?, ?)
     ON CONFLICT(workspace_id) DO UPDATE SET canonical_path = excluded.canonical_path, last_seen_at = excluded.last_seen_at`,
  ).run(projectId, canonicalProject, now, now);

  const registry = readWorktreeRegistry(hooksDir);
  const liveAdmins = new Set<string>();
  for (const entry of Object.values(registry)) {
    if (entry.projectId !== projectId) continue;
    const adminName = path.basename(entry.path);
    if (!adminName) continue;
    liveAdmins.add(adminName);
    const workspaceId = `wt:${adminName}`;
    const sessionId = entry.sessionId;
    const canonical = path.resolve(entry.path).split(path.sep).join('/');
    db.prepare(
      `INSERT INTO workspaces
         (workspace_id, project_id, kind, admin_name, session_id, canonical_path, branch, state, dirty, created_at, last_seen_at)
       VALUES (?, ?, 'session-worktree', ?, ?, ?, ?, 'active', 1, ?, ?)
       ON CONFLICT(workspace_id) DO UPDATE SET
         session_id = excluded.session_id,
         canonical_path = excluded.canonical_path,
         branch = excluded.branch,
         state = 'active',
         last_seen_at = excluded.last_seen_at`,
    ).run(workspaceId, projectId, adminName, sessionId, canonical, entry.branch, now, now);
  }

  const rows = db
    .prepare("SELECT workspace_id, admin_name, canonical_path FROM workspaces WHERE project_id = ? AND kind = 'session-worktree'")
    .all(projectId) as Array<{ workspace_id: string; admin_name: string | null; canonical_path: string }>;
  for (const row of rows) {
    if (row.admin_name && liveAdmins.has(row.admin_name)) continue;
    if (existsSync(row.canonical_path)) {
      db.prepare("UPDATE workspaces SET state = 'orphaned', last_seen_at = ? WHERE workspace_id = ?").run(now, row.workspace_id);
    } else {
      db.prepare('DELETE FROM workspaces WHERE workspace_id = ?').run(row.workspace_id);
    }
  }
}

export function resolveWorkspaceRow(
  db: DatabaseSync,
  projectId: number,
  ref: string | null | undefined,
): WorkspaceInfo | null {
  const workspaceId = !ref || ref === 'baseline' ? 'baseline' : ref.startsWith('wt:') ? ref : null;
  let row: Record<string, unknown> | undefined;
  if (workspaceId) {
    row = db
      .prepare('SELECT * FROM workspaces WHERE project_id = ? AND workspace_id = ?')
      .get(projectId, workspaceId) as Record<string, unknown> | undefined;
  } else {
    row = db
      .prepare("SELECT * FROM workspaces WHERE project_id = ? AND kind = 'session-worktree' AND session_id = ? LIMIT 1")
      .get(projectId, ref ?? '') as Record<string, unknown> | undefined;
  }
  if (!row) return null;
  return {
    workspaceId: String(row.workspace_id),
    kind: row.kind === 'baseline' ? 'baseline' : 'session-worktree',
    adminName: typeof row.admin_name === 'string' ? row.admin_name : null,
    sessionId: typeof row.session_id === 'string' ? row.session_id : null,
    canonicalPath: String(row.canonical_path),
    branch: typeof row.branch === 'string' ? row.branch : null,
    state: String(row.state ?? 'active'),
    createdAt: String(row.created_at ?? ''),
    lastIndexedAt: typeof row.last_indexed_at === 'string' ? row.last_indexed_at : null,
  };
}

export function listWorkspaceInfos(db: DatabaseSync, projectId: number, projectRoot: string): WorkspaceInfo[] {
  reconcileProjectWorkspaces(db, projectId, projectRoot);
  const rows = db
    .prepare('SELECT * FROM workspaces WHERE project_id = ? ORDER BY CASE WHEN workspace_id = ? THEN 0 ELSE 1 END, workspace_id ASC')
    .all(projectId, 'baseline') as Array<Record<string, unknown>>;
  return rows.map((row) => ({
    workspaceId: String(row.workspace_id),
    kind: row.kind === 'baseline' ? 'baseline' : 'session-worktree',
    adminName: typeof row.admin_name === 'string' ? row.admin_name : null,
    sessionId: typeof row.session_id === 'string' ? row.session_id : null,
    canonicalPath: String(row.canonical_path),
    branch: typeof row.branch === 'string' ? row.branch : null,
    state: String(row.state ?? 'active'),
    createdAt: String(row.created_at ?? ''),
    lastIndexedAt: typeof row.last_indexed_at === 'string' ? row.last_indexed_at : null,
  }));
}
