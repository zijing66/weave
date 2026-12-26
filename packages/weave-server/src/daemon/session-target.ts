import path from 'node:path';
import { projectInScope } from './caller-scope.js';
import type { ProjectRepository } from '../repositories/projects.js';
import type { SessionRepository } from '../repositories/sessions.js';

export interface SessionProjectView {
  sessionId: string;
  title: string | null;
  projectId: number | null;
  projectName: string | null;
  projectPath: string | null;
}

export interface TargetProjectView {
  id: number;
  name: string;
  path: string;
}

export type SessionTargetReason =
  | 'ok'
  | 'session-not-found'
  | 'session-without-project'
  | 'project-not-found'
  | 'project-id-mismatch'
  | 'project-path-mismatch';

export interface SessionTargetCheck {
  ok: boolean;
  reason: SessionTargetReason;
  session: SessionProjectView | null;
  project: TargetProjectView | null;
}

function normalizedProjectPath(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function sameProjectPath(a: string, b: string): boolean {
  return normalizedProjectPath(a) === normalizedProjectPath(b);
}

export function verifySessionTarget(
  sessions: SessionRepository,
  projects: ProjectRepository,
  sessionId: string,
  expected: { projectId?: number; projectPath?: string },
): SessionTargetCheck {
  const session = sessions.getBySessionId(sessionId);
  if (!session || !projectInScope(session.projectId)) {
    return { ok: false, reason: 'session-not-found', session: null, project: null };
  }
  const row = session.projectId !== null ? projects.getById(session.projectId) : undefined;
  const project = row ? { id: row.id, name: row.name, path: row.path } : null;
  const view: SessionProjectView = {
    sessionId: session.sessionId,
    title: session.title,
    projectId: session.projectId,
    projectName: project?.name ?? null,
    projectPath: project?.path ?? null,
  };
  if (session.projectId === null) {
    return { ok: false, reason: 'session-without-project', session: view, project: null };
  }
  if (!project) {
    return { ok: false, reason: 'project-not-found', session: view, project: null };
  }
  if (expected.projectId !== undefined && session.projectId !== expected.projectId) {
    return { ok: false, reason: 'project-id-mismatch', session: view, project };
  }
  if (expected.projectPath !== undefined && !sameProjectPath(project.path, expected.projectPath)) {
    return { ok: false, reason: 'project-path-mismatch', session: view, project };
  }
  return { ok: true, reason: 'ok', session: view, project };
}
