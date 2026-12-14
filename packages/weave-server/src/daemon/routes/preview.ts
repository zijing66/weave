import type { IncomingMessage, ServerResponse } from 'node:http';
import type { WeaveServerDeps } from '../server.js';
import { sendJson } from '../http.js';
import { previewCapabilities } from '../../runtime/screen/capabilities.js';
import { discoverPreviewTargets } from '../../runtime/screen/discover.js';

/**
 * 实时预览域：能力探测（dashboard 门内）。信令与 JPEG 通道走 WS，在
 * ws-endpoint 的 upgrade 路由里另接。
 */
export async function handlePreviewRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WeaveServerDeps,
  pathname: string,
  url: URL,
): Promise<boolean> {
  if (pathname === '/preview/capabilities' && req.method === 'GET') {
    sendJson(res, 200, await previewCapabilities(url.searchParams.get('probe') === '1'));
    return true;
  }
  const discover = /^\/projects\/(\d+)\/preview-targets$/.exec(pathname);
  if (discover && req.method === 'GET') {
    const projectId = Number(discover[1]);
    if (!deps.projects.getById(projectId)) {
      sendJson(res, 404, { error: 'Project not found' });
      return true;
    }
    sendJson(res, 200, { targets: await discoverPreviewTargets(deps, projectId) });
    return true;
  }
  return false;
}
