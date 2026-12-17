import { randomUUID } from 'node:crypto';
import type { MessageDelivererDeps, SendInput, SendResult } from './types.js';

/**
 * 跨机分流（F1）的投递半边：`peer:<name>/<sessionId>` 目标 → 对端
 * `/federation/call` inject。投递器内的一个分支（D8 MessageRouter 特例），
 * 不是新抽象层。请求形状/超时归 federation-client（此处只声明它实现的最小面，
 * 投递器不 import node:https——hooks 层保持无传输依赖）。
 */

/** federation-client.peerRequest 的最小结构面（测试注入同形）。 */
export type PeerRequestLike = (
  peer: { host: string; port: number; fingerprint: string | null },
  req: { method: 'GET' | 'POST'; path: string; body?: unknown; token?: string },
) => Promise<{ ok: boolean; status: number; body: string }>;

/** `peer:<peerName>/<sessionId>` 解析（斜杠后的 sessionId 允许含斜杠吗——
 *  session id 是宿主 UUID，不含斜杠；这里按最后一个 `/` 切，名字先取）。 */
export function parsePeerTarget(toSessionId: string): { peerName: string; sessionId: string } | null {
  const m = toSessionId.match(/^peer:([^/]+)\/(.+)$/);
  if (!m) return null;
  return { peerName: decodeURIComponent(m[1]!), sessionId: m[2]! };
}

/**
 * 跨机分支（F1）：peer 目标 → 对端 /federation/call inject（inject-only，D8）。
 * 路由表查不到 = 404；对端拒绝按 HTTP 映射（403→409 拒绝、502 前缺省）。
 * 远程消息不进本地管道（没有本地会话行可挂），同步等对端回执——202 算送达。
 */
export async function sendToPeer(
  input: SendInput,
  deps: Pick<MessageDelivererDeps, 'peerRoute' | 'peerRequestImpl'>,
): Promise<SendResult> {
  const parsed = parsePeerTarget(input.toSessionId);
  if (!parsed) return { ok: false, status: 400, error: 'Malformed peer target (expect peer:<name>/<sessionId>)' };
  const route = deps.peerRoute?.(parsed.peerName);
  if (!route) return { ok: false, status: 404, error: `Unknown peer: ${parsed.peerName}` };
  const request =
    deps.peerRequestImpl ??
    // 缺省 = 真 https+TOFU 通道：动态 import（hooks 层保持无传输依赖，同
    // nodemailer 的旁路载入手法）。测试注入 mock 走显式 peerRequestImpl。
    ((await import('../../daemon/federation-client.js')).peerRequest as PeerRequestLike);
  if (!request) return { ok: false, status: 503, error: 'Federation transport unavailable' };
  try {
    const res = await request(
      { host: route.host, port: route.port, fingerprint: route.fingerprint },
      {
        method: 'POST',
        path: '/federation/call',
        token: route.token,
        body: {
          service: 'inject',
          params: {
            sessionId: parsed.sessionId,
            text: input.text,
            fromPeerName: parsed.peerName,
          },
        },
      },
    );
    if (res.status === 404) return { ok: false, status: 404, error: 'Peer rejected the call (unknown service)' };
    if (res.status === 403) return { ok: false, status: 409, error: 'Peer refused the call (token invalid — re-pair)' };
    if (res.status >= 400) return { ok: false, status: 502, error: `Peer call failed: HTTP ${res.status}` };
    return {
      ok: true,
      messageId: randomUUID(),
      status: 'delivered',
      message: {
        id: randomUUID(),
        sessionId: input.toSessionId,
        text: input.text,
        mode: 'inject',
        channel: 'inject',
        status: 'delivered',
        settledAt: new Date().toISOString(),
        at: new Date().toISOString(),
      },
    };
  } catch (err) {
    return { ok: false, status: 502, error: `Peer unreachable: ${err instanceof Error ? err.message : String(err)}` };
  }
}
