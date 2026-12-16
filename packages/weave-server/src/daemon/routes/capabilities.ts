import type { IncomingMessage, ServerResponse } from 'node:http';
import { sendJson } from '../http.js';
import { installCapabilities } from '../../install/harness-meta.js';

/** 安装属性矩阵（harness 适配 × 安装范围；web 拖拽/点击禁用共用）。 */
export async function handleCapabilitiesRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
): Promise<boolean> {
  if (pathname === '/capabilities' && req.method === 'GET') {
    sendJson(res, 200, installCapabilities());
    return true;
  }
  return false;
}
