import type { IncomingMessage, ServerResponse } from 'node:http';
import { isHarness } from '@weavecode/core';
import type { WeaveServerDeps } from '../server.js';
import { readJson, sendJson } from '../http.js';
import { createDecisionModelTier } from '../../hooks/decision-judge.js';
import { judgeByNoul } from '../../hooks/decision-kernel.js';
import { readDecisionJudgeConfig } from '../decision-config.js';
import { callerAuthType, projectInScope, scopedProjectIds } from '../caller-scope.js';
import {
  normalizeProjectIds,
  PROJECT_CONTEXT_MAX_PROJECTS,
  sessionContextReadState,
  type SessionProjectContextRow,
  type SessionProjectContextService,
} from '../session-context.js';

interface ProjectView {
  id: number;
  name: string | null;
  root: string | null;
  available: boolean;
  unavailableReason?: 'project_missing' | 'project_forbidden' | 'project_archived';
}

function projectViewOf(deps: WeaveServerDeps, id: number): ProjectView {
  const p = deps.projects.getById(id);
  if (!p) return { id, name: null, root: null, available: false, unavailableReason: 'project_missing' };
  if (!projectInScope(id)) {
    return { id, name: null, root: null, available: false, unavailableReason: 'project_forbidden' };
  }
  if (p.archivedAt) {
    return { id, name: p.name, root: p.path, available: false, unavailableReason: 'project_archived' };
  }
  return { id, name: p.name, root: p.path, available: true };
}

function contextView(
  deps: WeaveServerDeps,
  row: SessionProjectContextRow | null,
): Record<string, unknown> {
  const state = sessionContextReadState(row);
  if (!row || state === 'unconfigured') {
    return {
      state: 'unconfigured',
      derived: false,
      revision: 0,
      updatedAt: null,
      effectiveAt: null,
      primary: null,
      projects: [],
      mirrorError: null,
      lifecycle: null,
    };
  }
  return {
    state,
    derived: false,
    revision: row.revision,
    updatedAt: row.updatedAt,
    effectiveAt: row.effectiveAt,
    primary: row.primaryProjectId != null ? projectViewOf(deps, row.primaryProjectId) : null,
    projects: row.projectIds.map((id) => projectViewOf(deps, id)),
    mirrorError: row.mirrorError,
    lifecycle: row.state,
  };
}

function callerCanWriteHostProject(hostProjectId: number): boolean {
  if (callerAuthType() !== 'project-token') return true;
  const scope = scopedProjectIds();
  return scope === null || scope.includes(hostProjectId);
}

function latestHarnessOf(deps: WeaveServerDeps, sessionId: string): string | null {
  const latest = deps.hookEvents?.listBySession(sessionId, 1) ?? [];
  const src = latest[latest.length - 1]?.source;
  return isHarness(src) ? src : null;
}

function hostProjectOfSession(
  deps: WeaveServerDeps,
  sessionId: string,
): { projectId: number; harness: string | null } | null {
  const session = deps.hookSessions?.getBySessionId(sessionId);
  if (!session || session.projectId == null) return null;
  return { projectId: session.projectId, harness: latestHarnessOf(deps, sessionId) };
}

function requireService(
  res: ServerResponse,
  deps: WeaveServerDeps,
): SessionProjectContextService | null {
  if (!deps.sessionContexts) {
    sendJson(res, 503, { error: 'Session context subsystem unavailable' });
    return null;
  }
  return deps.sessionContexts;
}

function rejectSessionContextHost(
  res: ServerResponse,
  deps: WeaveServerDeps,
  hostProjectId: number,
  sessionId: string,
  svc: SessionProjectContextService,
): { project: NonNullable<ReturnType<WeaveServerDeps['projects']['getById']>> } | null {
  const session = deps.hookSessions?.getBySessionId(sessionId);
  const row = svc.raw(sessionId);
  if (!session && !row) {
    sendJson(res, 404, { error: 'Session not found' });
    return null;
  }
  const host = deps.projects.getById(hostProjectId);
  if (!host) {
    sendJson(res, 404, { error: 'Project not found' });
    return null;
  }
  if (host.superagent !== true) {
    sendJson(res, 409, { error: 'project_context_unsupported' });
    return null;
  }
  if (!projectInScope(hostProjectId)) {
    sendJson(res, 403, { error: 'project_context_forbidden' });
    return null;
  }
  return { project: host };
}

/**
 * 每会话跨项目元信息路由：GET/PUT /sessions/:id/project-context 与
 * pending/operation 独立实体入口。
 */
export async function handleSessionContextRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WeaveServerDeps,
  pathname: string,
  _url: URL,
): Promise<boolean> {
  const considerMatch = pathname.match(/^\/sessions\/([^/]+)\/project-context\/consider$/);
  if (considerMatch && req.method === 'POST') {
    const sessionId = decodeURIComponent(considerMatch[1]!);
    const svc = requireService(res, deps);
    if (!svc) return true;
    const row = svc.raw(sessionId);
    const sessionHost = hostProjectOfSession(deps, sessionId);
    if (!row && !sessionHost) {
      sendJson(res, 404, { error: 'Session not found' });
      return true;
    }
    const hostProjectId = row?.hostProjectId ?? sessionHost!.projectId;
    if (!rejectSessionContextHost(res, deps, hostProjectId, sessionId, svc)) return true;
    if (!callerCanWriteHostProject(hostProjectId)) {
      sendJson(res, 403, { error: 'project_context_forbidden' });
      return true;
    }
    if (row && sessionContextReadState(row) === 'unsupported_version') {
      sendJson(res, 409, { error: 'unsupported_version' });
      return true;
    }
    let body: unknown;
    try {
      body = await readJson(req);
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' });
      return true;
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      sendJson(res, 400, { error: 'Body must be a JSON object' });
      return true;
    }
    const obj = body as { candidateProjectIds?: unknown };
    if (
      !Array.isArray(obj.candidateProjectIds) ||
      obj.candidateProjectIds.some(
        (v) => typeof v !== 'number' || !Number.isInteger(v) || v <= 0,
      )
    ) {
      sendJson(res, 400, { error: '"candidateProjectIds" must be an array of positive integers' });
      return true;
    }
    const rawIds = [...new Set(obj.candidateProjectIds as number[])];
    const existing = row?.projectIds ?? [];
    const primaryId = row?.primaryProjectId ?? null;
    const valid: Array<{ id: number; name: string; root: string }> = [];
    const skipped: number[] = [];
    for (const id of rawIds) {
      if (id === hostProjectId || id === primaryId || existing.includes(id)) {
        skipped.push(id);
        continue;
      }
      const p = deps.projects.getById(id);
      if (!p || !projectInScope(id) || p.archivedAt) {
        skipped.push(id);
        continue;
      }
      valid.push({ id, name: p.name, root: p.path });
    }
    if (valid.length === 0) {
      sendJson(res, 200, { decided: 'decision-model', added: [], skipped, undecided: [] });
      return true;
    }
    const prompt = (deps.hookEvents?.latestPromptOf(sessionId) ?? '').slice(0, 4096);
    if (!prompt.trim()) {
      sendJson(res, 200, {
        decided: 'agent',
        added: [],
        skipped,
        undecided: valid.map((v) => v.id),
        reason: 'no-prompt',
      });
      return true;
    }
    const model =
      deps.decisionModel ??
      createDecisionModelTier({ config: () => readDecisionJudgeConfig(deps.decisionKeyPath) });
    const questions: Record<string, { type: 'noul'; instructions: string }> = {};
    for (const c of valid) {
      questions[String(c.id)] = {
        type: 'noul',
        instructions:
          `当前用户 prompt 是否真的需要将项目「${c.name}」（${c.root}）作为本会话的关联工作上下文` +
          '（其代码/文件/记录会被查阅或修改），而非顺带提及？只按当前 prompt 判断。',
      };
    }
    let answers: Record<string, number> | null = null;
    try {
      answers = await model.ask({ questions, upstream: prompt });
    } catch {
      answers = null;
    }
    if (!answers) {
      sendJson(res, 200, {
        decided: 'agent',
        added: [],
        skipped,
        undecided: valid.map((v) => v.id),
        reason: 'decision-model-unavailable',
      });
      return true;
    }
    const yesIds: number[] = [];
    const undecided: number[] = [];
    for (const c of valid) {
      const noul = answers[String(c.id)];
      if (typeof noul !== 'number' || !Number.isFinite(noul)) {
        undecided.push(c.id);
        continue;
      }
      const verdict = judgeByNoul(noul);
      if (verdict === 'yes') yesIds.push(c.id);
      else if (verdict === 'no') skipped.push(c.id);
      else undecided.push(c.id);
    }
    const harness = row?.harness ?? sessionHost?.harness ?? '';
    const toAdd = yesIds.slice(0, Math.max(0, PROJECT_CONTEXT_MAX_PROJECTS - existing.length));
    for (const id of yesIds.slice(toAdd.length)) undecided.push(id);
    if (toAdd.length === 0) {
      sendJson(res, 200, { decided: 'decision-model', added: [], skipped, undecided });
      return true;
    }
    let currentRow = row;
    let pending = [...toAdd];
    let added: number[] = [];
    let conflictExhausted = false;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const baseIds = currentRow?.projectIds ?? existing;
      const nextIds = [...baseIds, ...pending.filter((id) => !baseIds.includes(id))];
      const saved = svc.saveProjectIds({
        sessionId,
        expectedRevision: currentRow?.revision ?? 0,
        projectIds: nextIds,
        ...(currentRow ? {} : { hostProjectId, harness }),
      });
      if (saved.ok) {
        added = pending;
        break;
      }
      if (saved.error === 'revision_conflict') {
        currentRow = svc.raw(sessionId);
        const newBase = currentRow?.projectIds ?? [];
        pending = pending.filter((id) => !newBase.includes(id));
        if (pending.length === 0) {
          added = [];
          break;
        }
        if (attempt === 1) conflictExhausted = true;
        continue;
      }
      if (saved.error === 'unsupported_version') {
        sendJson(res, 409, { error: 'unsupported_version' });
        return true;
      }
      sendJson(res, 400, { error: saved.message ?? 'Invalid project context' });
      return true;
    }
    if (conflictExhausted) {
      sendJson(res, 409, {
        error: 'revision_conflict',
        currentRevision: svc.raw(sessionId)?.revision ?? 0,
      });
      return true;
    }
    if (added.length > 0) deps.dataBus?.emit({ key: 'sessions' });
    sendJson(res, 200, { decided: 'decision-model', added, skipped, undecided });
    return true;
  }

  const ctxMatch = pathname.match(/^\/sessions\/([^/]+)\/project-context$/);
  if (ctxMatch) {
    const sessionId = decodeURIComponent(ctxMatch[1]!);
    const sessionHost = hostProjectOfSession(deps, sessionId);
    const svc = deps.sessionContexts ?? null;
    const row = svc?.raw(sessionId) ?? null;
    if (!row && !sessionHost) {
      sendJson(res, 404, { error: 'Session not found' });
      return true;
    }
    const hostProjectId = row?.hostProjectId ?? sessionHost!.projectId;
    const host = deps.projects.getById(hostProjectId);
    if (!host) {
      sendJson(res, 404, { error: 'Project not found' });
      return true;
    }
    if (host.superagent !== true) {
      if (req.method !== 'GET') {
        sendJson(res, 409, { error: 'project_context_unsupported' });
        return true;
      }
      if (!projectInScope(hostProjectId)) {
        sendJson(res, 403, { error: 'project_context_forbidden' });
        return true;
      }
      const projectId = sessionHost?.projectId ?? row?.hostProjectId ?? null;
      const project = projectId != null ? deps.projects.getById(projectId) : undefined;
      const primary = project ? projectViewOf(deps, project.id) : null;
      sendJson(res, 200, {
        state: primary ? 'configured' : 'empty',
        derived: true,
        revision: 0,
        updatedAt: null,
        effectiveAt: null,
        primary,
        projects: [],
        mirrorError: null,
        lifecycle: null,
      });
      return true;
    }
    if (!svc) {
      sendJson(res, 503, { error: 'Session context subsystem unavailable' });
      return true;
    }
    if (!rejectSessionContextHost(res, deps, hostProjectId, sessionId, svc)) return true;

    if (req.method === 'GET') {
      sendJson(res, 200, contextView(deps, row));
      return true;
    }
    if (req.method === 'PUT') {
      if (!callerCanWriteHostProject(hostProjectId)) {
        sendJson(res, 403, { error: 'project_context_forbidden' });
        return true;
      }
      let body: unknown;
      try {
        body = await readJson(req);
      } catch {
        sendJson(res, 400, { error: 'Invalid JSON body' });
        return true;
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        sendJson(res, 400, { error: 'Body must be a JSON object' });
        return true;
      }
      const obj = body as Record<string, unknown>;
      if (Object.keys(obj).some((k) => k !== 'revision' && k !== 'projectIds')) {
        sendJson(res, 400, { error: 'Unexpected field in body' });
        return true;
      }
      if (
        typeof obj.revision !== 'number' ||
        !Number.isInteger(obj.revision) ||
        obj.revision < 0
      ) {
        sendJson(res, 400, { error: '"revision" must be a non-negative integer' });
        return true;
      }
      if (
        !Array.isArray(obj.projectIds) ||
        obj.projectIds.some((v) => typeof v !== 'number' || !Number.isInteger(v) || v <= 0)
      ) {
        sendJson(res, 400, { error: '"projectIds" must be an array of positive integers' });
        return true;
      }
      let projectIds: number[];
      try {
        projectIds = normalizeProjectIds(obj.projectIds as number[]);
      } catch {
        sendJson(res, 400, { error: '"projectIds" must be an array of positive integers' });
        return true;
      }
      if (projectIds.length > PROJECT_CONTEXT_MAX_PROJECTS) {
        sendJson(res, 400, {
          error: `"projectIds" exceeds the limit of ${PROJECT_CONTEXT_MAX_PROJECTS}`,
        });
        return true;
      }
      if (row?.primaryProjectId != null && projectIds.includes(row.primaryProjectId)) {
        sendJson(res, 400, { error: '"projectIds" must not include the primary project' });
        return true;
      }
      for (const id of projectIds) {
        const p = deps.projects.getById(id);
        if (!p) {
          sendJson(res, 404, { error: 'Project not found' });
          return true;
        }
        if (!projectInScope(id)) {
          sendJson(res, 403, { error: 'project_context_forbidden' });
          return true;
        }
        if (p.archivedAt) {
          sendJson(res, 409, { error: 'project_archived' });
          return true;
        }
      }
      const harness = row?.harness ?? sessionHost?.harness ?? '';
      const saved = svc.saveProjectIds({
        sessionId,
        expectedRevision: obj.revision,
        projectIds,
        ...(row ? {} : { hostProjectId }),
        ...(row ? {} : { harness }),
      });
      if (!saved.ok) {
        if (saved.error === 'revision_conflict') {
          sendJson(res, 409, {
            error: 'revision_conflict',
            currentRevision: saved.currentRevision ?? 0,
          });
        } else if (saved.error === 'unsupported_version') {
          sendJson(res, 409, { error: 'unsupported_version' });
        } else {
          sendJson(res, 400, { error: saved.message ?? 'Invalid project context' });
        }
        return true;
      }
      deps.dataBus?.emit({ key: 'sessions' });
      sendJson(res, 200, contextView(deps, svc.raw(sessionId)));
      return true;
    }
    return false;
  }

  const pendingMatch = pathname.match(/^\/session-context\/pending\/([^/]+)$/);
  if (pendingMatch && req.method === 'GET') {
    const svc = requireService(res, deps);
    if (!svc) return true;
    const instanceId = decodeURIComponent(pendingMatch[1]!);
    const pending = svc.getPending(instanceId);
    if (!pending) {
      sendJson(res, 200, { state: 'precreated', instanceId });
      return true;
    }
    if (!projectInScope(pending.projectId)) {
      sendJson(res, 403, { error: 'project_context_forbidden' });
      return true;
    }
    const op = svc.getOperation(pending.operationId);
    const sessionId = pending.expectedSessionId ?? op?.sessionId ?? null;
    sendJson(res, 200, {
      state: pending.state,
      instanceId: pending.instanceId,
      operationId: pending.operationId,
      projectId: pending.projectId,
      harness: pending.harness,
      expectedSessionId: pending.expectedSessionId,
      sessionId,
      context: pending.context,
      createdAt: pending.createdAt,
      updatedAt: pending.updatedAt,
      expiresAt: pending.expiresAt,
    });
    return true;
  }

  const opMatch = pathname.match(/^\/session-context\/operations\/([^/]+)$/);
  if (opMatch && req.method === 'GET') {
    const svc = requireService(res, deps);
    if (!svc) return true;
    const operationId = decodeURIComponent(opMatch[1]!);
    const op = svc.getOperation(operationId);
    if (!op) {
      sendJson(res, 200, { state: 'precreated', operationId });
      return true;
    }
    if (!projectInScope(op.projectId)) {
      sendJson(res, 403, { error: 'project_context_forbidden' });
      return true;
    }
    const row = op.sessionId ? svc.raw(op.sessionId) : null;
    sendJson(res, 200, {
      operationId: op.operationId,
      state: op.state,
      projectId: op.projectId,
      harness: op.harness,
      instanceId: op.instanceId,
      sessionId: op.sessionId,
      error: op.error,
      result: op.result,
      createdAt: op.createdAt,
      updatedAt: op.updatedAt,
      expiresAt: op.expiresAt,
      ...(row ? { projectContext: contextView(deps, row) } : {}),
    });
    return true;
  }

  return false;
}
