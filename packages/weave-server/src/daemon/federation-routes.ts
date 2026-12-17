import type { IncomingMessage, ServerResponse } from 'node:http';
import type { WeaveServerDeps } from './server.js';
import { sendJson } from './http.js';
import { handleDiscoverRoute } from './mdns-advertiser.js';
import { handleFederationPeerRoutes } from './federation/peer-routes.js';
import { handleFederationProxyRoutes } from './federation/peer-proxy-routes.js';
import { handleFederationInvitationRoutes } from './federation/invitation-routes.js';

export { peerByToken, resetPairingForTest } from './federation/shared.js';

/**
 * /federation/* 的**全量面**（F1 起）：peer 注册表 CRUD + pairing 全链（出站
 * 接线）+ caps 互报 + call 服务门 + 心跳。认证口径：
 * - 管理面（peer CRUD / pairing 发起 / discover）走既有认证门（本会话内）；
 * - `/federation/pair`（对端来交换）、`/federation/heartbeat`、`/federation/call`
 *   只认 per-peer token（豁免段模式同 `/webhooks/orchestrate/`）——**绝不收
 *   本机 localToken**；`/federation/caps` 是互报读端点，同样挂 per-peer token 门
 *   （不外露给无凭据者）。
 */
export async function handleFederationRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WeaveServerDeps,
  pathname: string,
): Promise<boolean> {
  if (!pathname.startsWith('/federation')) return false;
  if (!deps.peers) {
    sendJson(res, 503, { error: 'Federation unavailable' });
    return true;
  }

  if (await handleFederationPeerRoutes(req, res, deps, pathname)) return true;
  if (await handleFederationProxyRoutes(req, res, deps, pathname)) return true;
  if (await handleFederationInvitationRoutes(req, res, deps, pathname)) return true;

  // 局域网 mDNS 浏览快照（发现 ≠ 可用）。
  if (pathname === '/federation/discover') {
    return await handleDiscoverRoute(req, res);
  }

  // 未知子路径（默认拒绝：服务表里没有就不可触达）：404。
  sendJson(res, 404, { error: 'Not found' });
  return true;
}
