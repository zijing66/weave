import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import type { WeaveServerDeps } from '../server.js';
import { sendJson } from '../http.js';
import { readPeerToken } from '../peer-tokens.js';
import { tokenFileOf } from '../../repositories/peers.js';
import { peerRequest, describePeerError, peerEndpointOf } from '../federation-client.js';
import { withPeerNames } from '../../rpg/invitations.js';
import { federate, parseBody } from './shared.js';

/**
 * RPG 跨机邀请路由（F2，HITL）：列表、接受/拒绝、发起。
 * 返回 true = 本路由认领。
 */
export async function handleFederationInvitationRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WeaveServerDeps,
  pathname: string,
): Promise<boolean> {
  const peers = deps.peers!;

  // --- RPG 跨机邀请（F2，HITL）：发起 = 打对端 call rpg.invite；收到的待办 =
  // rpg_invitations 表（接受/拒绝必须手动点）。列表惰性跑一次 48h 过期扫。
  if (pathname === '/federation/invitations' && req.method === 'GET') {
    if (!deps.rpgInvitations) {
      sendJson(res, 503, { error: 'RPG invitations subsystem unavailable' });
      return true;
    }
    deps.rpgInvitations.expireOverdue();
    federate(deps);
    sendJson(res, 200, { invitations: withPeerNames(deps.rpgInvitations.list(), peers) });
    return true;
  }

  const inviteDecision = pathname.match(/^\/federation\/invitations\/(\d+)\/(accept|decline)$/);
  if (inviteDecision && req.method === 'POST') {
    if (!deps.rpgInvitations) {
      sendJson(res, 503, { error: 'RPG invitations subsystem unavailable' });
      return true;
    }
    const id = Number(inviteDecision[1]);
    const status = inviteDecision[2] === 'accept' ? 'accepted' : 'declined';
    // HITL 铁律：决定只能由用户手动发起——decided_by 恒 manual（自动模式默认关，
    // v1 不给自动接受的写入口）。
    const ok = deps.rpgInvitations.decide(id, status, 'manual');
    if (!ok) {
      sendJson(res, 409, { error: 'invitation is not pending (already decided or expired)' });
      return true;
    }
    federate(deps);
    sendJson(res, 200, { invitation: withPeerNames([deps.rpgInvitations.getById(id)!], peers)[0] });
    return true;
  }

  // 邀请发起（本机协调者视角）：选一个已配对在线 peer → 选团队/场景 → 经
  // federation-client 打对端 /federation/call 的 rpg.invite 行（对端落一条待确认
  // 记录；对端不可达/拒绝如实回错）。
  if (pathname === '/federation/invitations/send' && req.method === 'POST') {
    const body = await parseBody(
      req,
      res,
      z
        .object({
          peerId: z.string().min(1).max(100),
          team: z.string().min(1).max(200),
          scene: z.string().max(200).optional(),
          roles: z
            .array(z.object({ role: z.string().min(1).max(200), module: z.string().max(200).optional() }).strict())
            .max(50)
            .optional(),
          message: z.string().max(2_000).optional(),
        })
        .strict(),
    );
    if (!body) return true;
    const peer = peers.getById(body.peerId);
    if (!peer || !peer.enabled) {
      sendJson(res, 404, { error: `Unknown peer: ${body.peerId}` });
      return true;
    }
    const endpoint = peerEndpointOf(peer);
    if (!endpoint) {
      sendJson(res, 400, { error: 'peer endpoint unavailable (host/port missing)' });
      return true;
    }
    const tokenDir = deps.peerTokensDir;
    const token = tokenDir ? readPeerToken(tokenDir, peer.id, tokenFileOf)?.token : undefined;
    if (!token) {
      sendJson(res, 409, { error: 'no per-peer token for this peer — pair first' });
      return true;
    }
    let r;
    try {
      r = await peerRequest(endpoint, {
        method: 'POST',
        path: '/federation/call',
        token,
        body: {
          service: 'rpg.invite',
          params: {
            team: body.team,
            ...(body.scene != null ? { scene: body.scene } : {}),
            ...(body.roles != null ? { roles: body.roles } : {}),
            ...(body.message != null ? { message: body.message } : {}),
          },
        },
      });
    } catch (err) {
      const { reason, message } = describePeerError(err);
      sendJson(res, reason === 'refused' ? 409 : 502, { error: `peer invite failed (${reason}): ${message}` });
      return true;
    }
    if (!r.ok) {
      sendJson(res, 502, { error: `peer rejected invite: HTTP ${r.status} ${r.body.slice(0, 200)}` });
      return true;
    }
    sendJson(res, 200, { ok: true, peer: peer.name });
    return true;
  }

  return false;
}
