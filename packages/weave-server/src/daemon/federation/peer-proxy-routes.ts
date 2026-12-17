import type { IncomingMessage, ServerResponse } from 'node:http';
import type { WeaveServerDeps } from '../server.js';
import { sendJson } from '../http.js';
import { readPeerToken } from '../peer-tokens.js';
import { tokenFileOf } from '../../repositories/peers.js';
import { peerRequest, describePeerError, peerEndpointOf } from '../federation-client.js';
import { PEER_SESSIONS_CACHE_MS, peerSessionsCache } from './shared.js';

/**
 * 联邦对端只读代理路由：对端会话清单、可见项目、启动条目与实例。
 * 返回 true = 本路由认领。
 */
export async function handleFederationProxyRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WeaveServerDeps,
  pathname: string,
): Promise<boolean> {
  const peers = deps.peers!;
  const tokenDir = deps.peerTokensDir;

  // 对端只读会话清单（F2 跨机角色卡/跨机看板的数据源）：经 call sessions.list
  // 查对端，30s 内存缓存 + federation 帧失效——不每渲染打一次。只读、绝不写远端。
  const peerSessions = pathname.match(/^\/federation\/peers\/([\w-]+)\/sessions$/);
  if (peerSessions && req.method === 'GET') {
    const peer = peers.getById(peerSessions[1]!);
    if (!peer || !peer.enabled) {
      sendJson(res, 404, { error: 'Unknown peer' });
      return true;
    }
    const endpoint = peerEndpointOf(peer);
    if (!endpoint) {
      sendJson(res, 200, { peer: peer.name, online: false, sessions: [] });
      return true;
    }
    const cached = peerSessionsCache.get(peer.id);
    if (cached && Date.now() - cached.at < PEER_SESSIONS_CACHE_MS) {
      sendJson(res, 200, { peer: peer.name, online: cached.online, sessions: cached.sessions });
      return true;
    }
    const token = tokenDir ? readPeerToken(tokenDir, peer.id, tokenFileOf)?.token : undefined;
    if (!token) {
      sendJson(res, 409, { error: 'no per-peer token for this peer — pair first' });
      return true;
    }
    let online = false;
    let sessions: Array<{ sessionId: string; title: string | null; harness: string | null; turnOpen: boolean | null; lastSeenAt: string | null }> = [];
    try {
      const r = await peerRequest(endpoint, {
        method: 'POST',
        path: '/federation/call',
        token,
        body: { service: 'sessions.list', params: { limit: 100 } },
      });
      if (r.ok) {
        const parsed = JSON.parse(r.body) as { sessions?: typeof sessions };
        sessions = Array.isArray(parsed.sessions) ? parsed.sessions : [];
        online = true;
      }
    } catch {
      /* 对端不可达 = 如实给空账 + online:false */
    }
    peerSessionsCache.set(peer.id, { at: Date.now(), online, sessions });
    sendJson(res, 200, { peer: peer.name, online, sessions });
    return true;
  }

  // 对端可见项目（远程预览的项目选择面）：经 call projects.list 查对端。
  const peerProjects = pathname.match(/^\/federation\/peers\/([\w-]+)\/projects$/);
  if (peerProjects && req.method === 'GET') {
    const peer = peers.getById(peerProjects[1]!);
    if (!peer || !peer.enabled) {
      sendJson(res, 404, { error: 'Unknown peer' });
      return true;
    }
    const endpoint = peerEndpointOf(peer);
    const token = tokenDir ? readPeerToken(tokenDir, peer.id, tokenFileOf)?.token : undefined;
    if (!endpoint || !token) {
      sendJson(res, 409, { error: 'peer not reachable or not paired' });
      return true;
    }
    try {
      const r = await peerRequest(endpoint, {
        method: 'POST',
        path: '/federation/call',
        token,
        body: { service: 'projects.list', params: {} },
      });
      if (!r.ok) {
        sendJson(res, 502, { error: `peer rejected: HTTP ${r.status}` });
        return true;
      }
      sendJson(res, 200, JSON.parse(r.body) as unknown);
    } catch (err) {
      const { message } = describePeerError(err);
      sendJson(res, 502, { error: `peer unreachable: ${message}` });
    }
    return true;
  }

  // 对端启动条目与实例（画面入口的数据源）：经 call launch.state 查对端。
  const peerLaunch = pathname.match(/^\/federation\/peers\/([\w-]+)\/launch\/state$/);
  if (peerLaunch && req.method === 'GET') {
    const peer = peers.getById(peerLaunch[1]!);
    if (!peer || !peer.enabled) {
      sendJson(res, 404, { error: 'Unknown peer' });
      return true;
    }
    const projectId = Number(new URL(req.url ?? '/', 'http://localhost').searchParams.get('projectId'));
    if (!Number.isInteger(projectId)) {
      sendJson(res, 400, { error: 'projectId required' });
      return true;
    }
    const endpoint = peerEndpointOf(peer);
    const token = tokenDir ? readPeerToken(tokenDir, peer.id, tokenFileOf)?.token : undefined;
    if (!endpoint || !token) {
      sendJson(res, 409, { error: 'peer not reachable or not paired' });
      return true;
    }
    try {
      const r = await peerRequest(endpoint, {
        method: 'POST',
        path: '/federation/call',
        token,
        body: { service: 'launch.state', params: { projectId } },
      });
      if (!r.ok) {
        sendJson(res, r.status === 403 ? 403 : 502, { error: `peer rejected: HTTP ${r.status}` });
        return true;
      }
      sendJson(res, 200, JSON.parse(r.body) as unknown);
    } catch (err) {
      const { message } = describePeerError(err);
      sendJson(res, 502, { error: `peer unreachable: ${message}` });
    }
    return true;
  }

  return false;
}
