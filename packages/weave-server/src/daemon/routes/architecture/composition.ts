import type { IncomingMessage, ServerResponse } from 'node:http';
import type { WeaveServerDeps } from '../../server.js';
import { sendJson } from '../../http.js';

function queryRecord(url: URL): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  for (const [key, value] of url.searchParams.entries()) out[key] = value;
  return out;
}

export async function handleArchitectureCompositionRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WeaveServerDeps,
  projectId: number,
  suffix: string,
  url: URL,
): Promise<boolean> {
  if (req.method !== 'GET') return false;
  if (suffix === '/composition') {
    sendJson(res, 200, await deps.architecture!.composition(projectId, queryRecord(url)));
    return true;
  }
  if (suffix === '/dependencies') {
    sendJson(res, 200, await deps.architecture!.dependencies(projectId, queryRecord(url)));
    return true;
  }
  if (suffix === '/graph/bootstrap') {
    sendJson(res, 200, await deps.architecture!.queries.graphBootstrap(projectId, queryRecord(url)));
    return true;
  }
  if (suffix === '/graph/expand') {
    sendJson(res, 200, await deps.architecture!.queries.graphExpand(projectId, queryRecord(url)));
    return true;
  }
  if (suffix === '/graph/patch') {
    sendJson(res, 200, await deps.architecture!.queries.graphPatch(projectId, queryRecord(url)));
    return true;
  }
  return false;
}
