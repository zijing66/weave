import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import type { WeaveServerDeps } from '../../server.js';
import { readBody, sendJson } from '../../http.js';
import { projectInScope } from '../../caller-scope.js';
import { callerAuthType } from '../../caller-scope.js';
import { ArchitectureError } from '../../architecture/service.js';
import { installProvidersForLanguages } from '../../architecture/providers/installer.js';
import { decodeCursor } from '../../architecture/persistence/query.js';
import { handleArchitectureGovernanceRoutes } from './governance.js';
import { handleArchitectureCompositionRoutes } from './composition.js';
import { handleArchitectureIntelligenceRoutes } from './intelligence.js';
import { handleArchitectureWorkspaceRoutes } from './workspaces.js';

function sendError(res: ServerResponse, err: unknown): void {
  if (err instanceof ArchitectureError) {
    sendJson(res, err.status, { error: err.message, code: err.code });
    return;
  }
  const message = err instanceof Error ? err.message : String(err);
  sendJson(res, 500, { error: message, code: 'architecture-error' });
}

function queryRecord(url: URL): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  for (const [key, value] of url.searchParams.entries()) out[key] = value;
  return out;
}

function validateCommonQuery(url: URL): { workspaceId?: string; cursor?: string | null; limit?: string | null } {
  const workspaceId = url.searchParams.get('workspaceId') ?? undefined;
  const cursor = url.searchParams.get('cursor');
  if (cursor && decodeCursor(cursor) === null) {
    throw new ArchitectureError('invalid-input', 400, 'Invalid cursor');
  }
  const limit = url.searchParams.get('limit');
  if (limit !== null) {
    const n = Number(limit);
    if (!Number.isInteger(n) || n <= 0) {
      throw new ArchitectureError('invalid-input', 400, 'limit must be a positive integer');
    }
  }
  return { workspaceId, cursor, limit };
}

async function parseJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  let raw = '';
  try {
    raw = await readBody(req);
  } catch {
    throw new ArchitectureError('invalid-input', 400, 'Invalid request body');
  }
  if (!raw.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('body must be an object');
    }
    return parsed as Record<string, unknown>;
  } catch {
    throw new ArchitectureError('invalid-input', 400, 'Invalid JSON body');
  }
}

export async function handleArchitectureRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WeaveServerDeps,
  pathname: string,
  url: URL,
): Promise<boolean> {
  const match = pathname.match(/^\/projects\/(\d+)\/architecture(\/.*)?$/);
  if (!match) return false;
  if (!deps.architecture) {
    sendJson(res, 503, { error: 'Architecture service unavailable', code: 'architecture-disabled' });
    return true;
  }
  const projectId = Number(match[1]);
  const suffix = match[2] ?? '';
  const project = deps.projects.getById(projectId);
  if (!project) {
    sendJson(res, 404, { error: 'Project not found', code: 'project-not-found' });
    return true;
  }
  if (!projectInScope(projectId)) {
    sendJson(res, 403, { error: 'project outside the sharing scope of this peer', code: 'forbidden' });
    return true;
  }
  const service = deps.architecture;

  try {
    if (await handleArchitectureWorkspaceRoutes(req, res, deps, projectId, suffix, url)) return true;
    if (await handleArchitectureCompositionRoutes(req, res, deps, projectId, suffix, url)) return true;
    if (await handleArchitectureIntelligenceRoutes(req, res, deps, projectId, suffix, url)) return true;
    if (await handleArchitectureGovernanceRoutes(req, res, deps, projectId, suffix, url)) return true;
    if (suffix === '/status' && req.method === 'GET') {
      validateCommonQuery(url);
      sendJson(res, 200, await service.queries.status(projectId, {
        workspaceId: url.searchParams.get('workspaceId') ?? undefined,
      }));
      return true;
    }
    if (suffix === '/overview' && req.method === 'GET') {
      validateCommonQuery(url);
      sendJson(res, 200, await service.queries.overview(projectId, {
        workspaceId: url.searchParams.get('workspaceId') ?? undefined,
      }));
      return true;
    }
    if (suffix === '/reindex' && req.method === 'POST') {
      const body = await parseJsonBody(req);
      const workspaceId = typeof body.workspaceId === 'string' ? body.workspaceId : undefined;
      if (body.workspaceId !== undefined && typeof body.workspaceId !== 'string') {
        sendJson(res, 400, { error: 'workspaceId must be a string', code: 'invalid-input' });
        return true;
      }
      const mode = body.mode === undefined ? 'incremental' : body.mode;
      if (mode !== 'incremental' && mode !== 'full') {
        sendJson(res, 400, { error: 'mode must be incremental or full', code: 'invalid-input' });
        return true;
      }
      sendJson(res, 202, await service.reindex(projectId, mode, workspaceId));
      return true;
    }
    if (suffix === '/symbols' && req.method === 'GET') {
      validateCommonQuery(url);
      const q = url.searchParams.get('q');
      if (!q || !q.trim()) {
        sendJson(res, 400, { error: 'q is required', code: 'invalid-input' });
        return true;
      }
      sendJson(res, 200, await service.symbols(projectId, queryRecord(url)));
      return true;
    }
    if (suffix === '/evidence' && req.method === 'GET') {
      validateCommonQuery(url);
      sendJson(res, 200, await service.evidence(projectId, queryRecord(url)));
      return true;
    }
    if (suffix === '/providers' && req.method === 'GET') {
      sendJson(res, 200, await service.queries.providers(projectId));
      return true;
    }
    if (suffix === '/providers/rescan' && req.method === 'POST') {
      sendJson(res, 200, await service.queries.providersRescan(projectId));
      return true;
    }
    if (suffix === '/providers/install' && req.method === 'POST') {
      const authType = callerAuthType() ?? 'local-token';
      if (authType === 'project-token') {
        throw new ArchitectureError('forbidden', 403, 'Provider installation requires local dashboard credentials');
      }
      const body = await parseJsonBody(req);
      const languages = Array.isArray(body.languages)
        ? body.languages.filter((item): item is string => typeof item === 'string')
        : typeof body.language === 'string'
          ? [body.language]
          : [];
      if (languages.length === 0) {
        throw new ArchitectureError('invalid-input', 400, 'languages is required');
      }
      const installed = await installProvidersForLanguages(languages);
      const providers = await service.queries.providersRescan(projectId);
      sendJson(res, 200, { ...providers, installResult: installed });
      return true;
    }
    if (suffix === '/providers/tools/install' && req.method === 'POST') {
      const authType = callerAuthType() ?? 'local-token';
      if (authType === 'project-token') {
        throw new ArchitectureError('forbidden', 403, 'Managed tool installation requires local dashboard credentials');
      }
      const body = await parseJsonBody(req);
      const bin = typeof body.bin === 'string' ? body.bin.trim() : '';
      if (!bin) throw new ArchitectureError('invalid-input', 400, 'bin is required');
      const providerId = typeof body.providerId === 'string' && body.providerId.trim() ? body.providerId.trim() : undefined;
      const archivePath =
        typeof body.archivePath === 'string' && body.archivePath.trim() ? body.archivePath.trim() : undefined;
      if (archivePath && !path.isAbsolute(archivePath)) {
        throw new ArchitectureError('invalid-input', 400, 'archivePath must be absolute');
      }
      const allowDownload = body.allowDownload === true;
      const installed = await service.queries.installProviderTool(projectId, {
        bin,
        providerId,
        archivePath,
        allowDownload,
      });
      sendJson(res, 200, installed);
      return true;
    }
    if (suffix === '/providers/tools/uninstall' && req.method === 'POST') {
      const authType = callerAuthType() ?? 'local-token';
      if (authType === 'project-token') {
        throw new ArchitectureError('forbidden', 403, 'Managed tool uninstall requires local dashboard credentials');
      }
      const body = await parseJsonBody(req);
      const bin = typeof body.bin === 'string' ? body.bin.trim() : '';
      if (!bin) throw new ArchitectureError('invalid-input', 400, 'bin is required');
      const providerId = typeof body.providerId === 'string' && body.providerId.trim() ? body.providerId.trim() : undefined;
      const removed = await service.queries.uninstallProviderTool(projectId, { bin, providerId });
      sendJson(res, 200, removed);
      return true;
    }
    if (suffix === '/snapshots' && req.method === 'GET') {
      validateCommonQuery(url);
      sendJson(res, 200, await service.queries.listSnapshots(projectId, url.searchParams.get('limit')));
      return true;
    }
    const snapMatch = suffix.match(/^\/snapshots\/([^/]+)(\/files|\/symbols|\/edges)?$/);
    if (snapMatch && req.method === 'GET') {
      validateCommonQuery(url);
      const snapshotId = decodeURIComponent(snapMatch[1]!);
      const sub = snapMatch[2];
      if (!sub) sendJson(res, 200, await service.queries.getSnapshot(projectId, snapshotId));
      else if (sub === '/files') sendJson(res, 200, await service.queries.snapshotFiles(projectId, snapshotId, queryRecord(url)));
      else if (sub === '/symbols') sendJson(res, 200, await service.queries.snapshotSymbols(projectId, snapshotId, queryRecord(url)));
      else sendJson(res, 200, await service.queries.snapshotEdges(projectId, snapshotId, queryRecord(url)));
      return true;
    }
  } catch (err) {
    sendError(res, err);
    return true;
  }
  return false;
}
