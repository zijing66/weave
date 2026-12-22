import type { IncomingMessage, ServerResponse } from 'node:http';
import type { WeaveServerDeps } from '../../server.js';
import { readBody, sendJson } from '../../http.js';
import { ArchitectureError } from '../../architecture/service.js';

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
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('body must be object');
    return parsed as Record<string, unknown>;
  } catch {
    throw new ArchitectureError('invalid-input', 400, 'Invalid JSON body');
  }
}

export async function handleArchitectureWorkspaceRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WeaveServerDeps,
  projectId: number,
  suffix: string,
  url: URL,
): Promise<boolean> {
  const service = deps.architecture!;
  const method = req.method ?? 'GET';
  if (suffix === '/workspaces' && method === 'GET') {
    sendJson(res, 200, await service.workspaceOps.list(projectId, { lazy: url.searchParams.get('lazy') !== 'false' }));
    return true;
  }
  if (suffix === '/workspaces/compare' && method === 'POST') {
    const body = await parseJsonBody(req);
    sendJson(res, 200, await service.workspaceOps.compare(projectId, body));
    return true;
  }
  if (suffix === '/workspaces/merge-preview' && method === 'POST') {
    const body = await parseJsonBody(req);
    sendJson(res, 200, await service.workspaceOps.mergePreview(projectId, body));
    return true;
  }
  const reindexMatch = suffix.match(/^\/workspaces\/([^/]+)\/reindex$/);
  if (reindexMatch && method === 'POST') {
    const body = await parseJsonBody(req);
    const mode = body.mode === undefined ? 'incremental' : body.mode;
    if (mode !== 'incremental' && mode !== 'full') {
      throw new ArchitectureError('invalid-input', 400, 'mode must be incremental or full');
    }
    sendJson(res, 202, await service.reindex(projectId, mode, decodeURIComponent(reindexMatch[1]!)));
    return true;
  }
  const detailMatch = suffix.match(/^\/workspaces\/([^/]+)$/);
  if (detailMatch && method === 'GET') {
    sendJson(res, 200, await service.workspaceOps.detail(projectId, decodeURIComponent(detailMatch[1]!)));
    return true;
  }
  return false;
}
