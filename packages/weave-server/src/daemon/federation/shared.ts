import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import type { WeaveServerDeps } from '../server.js';
import { readJson, sendJson } from '../http.js';
import type { PeerRepository, PeerRow } from '../../repositories/peers.js';
import { readPeerToken } from '../peer-tokens.js';
import { tokenFileOf } from '../../repositories/peers.js';
import type { PairingSession } from '../federation.js';

export const PeerBody = z
  .object({
    name: z.string().min(1).max(100),
    host: z.string().min(1).max(255),
    port: z.number().int().min(1).max(65_535),
    fingerprint: z.string().regex(/^[0-9a-f]{1,64}$/i).max(64).optional(),
    /** 会话共享的项目范围（本机裁决）：null/缺省 = 全部项目；数组 = 只放行这些。 */
    scopeProjects: z.array(z.number().int()).nullable().optional(),
  })
  .strict();

export const PairRequestBody = z
  .object({
    code: z.string().regex(/^\d{6}$/),
    name: z.string().min(1).max(100),
    fingerprint: z.string().regex(/^[0-9a-f]{1,64}$/i).max(64),
  })
  .strict();

export const HeartbeatBody = z
  .object({ token: z.string().min(8).max(200) })
  .strict();

/** 活跃 pairing 要约（进程内存——重启即作废重开，短码本就是短命人工通道）。 */
let activePairing: PairingSession | null = null;

export function getActivePairing(): PairingSession | null {
  return activePairing;
}

export function setActivePairing(session: PairingSession | null): void {
  activePairing = session;
}

export function resetPairingForTest(): void {
  activePairing = null;
}

/** 对端 sessions.list 只读查询的短缓存（30s；federation 帧到即整表清空）。 */
export const PEER_SESSIONS_CACHE_MS = 30_000;
export const peerSessionsCache = new Map<
  string,
  { at: number; online: boolean; sessions: Array<{ sessionId: string; title: string | null; harness: string | null; turnOpen: boolean | null; lastSeenAt: string | null }> }
>();

/** federation 帧既是对端的失效信号，也是本端缓存的：心跳/call/管理面一动就整表清
 *  （对端 sessions.list 的 30s 短缓存随之失效——不靠计时器）。 */
export function federate(deps: WeaveServerDeps): void {
  peerSessionsCache.clear();
  deps.dataBus?.emit({ key: 'federation' });
}

/** per-peer token 门：对端来请求带的 token 换回本机的 peer 行（不存在/停用 = null）。 */
export function peerByToken(peers: PeerRepository, tokenDir: string | undefined, token: string): PeerRow | null {
  if (!tokenDir) return null;
  const row = peers.list().find((p) => readPeerToken(tokenDir, p.id, tokenFileOf)?.token === token);
  return row && row.enabled ? row : null;
}

export async function parseBody<T extends z.ZodTypeAny>(
  req: IncomingMessage,
  res: ServerResponse,
  schema: T,
): Promise<z.infer<T> | null> {
  let raw: unknown;
  try {
    raw = await readJson(req);
  } catch {
    sendJson(res, 400, { error: 'Invalid JSON body' });
    return null;
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    sendJson(res, 400, { error: parsed.error.issues.map((i) => i.message).join('; ') });
    return null;
  }
  return parsed.data as z.infer<T>;
}
