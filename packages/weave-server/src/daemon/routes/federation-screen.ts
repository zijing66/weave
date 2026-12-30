import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { WeaveServerDeps } from '../server.js';
import { acceptWebSocket, startReading, writeBinary, writeClose, writeText } from '../../runtime/terminal/ws-frame.js';
import { parseScreenTarget, serveScreen } from './screen-ws.js';
import { scopedTargetKeyOf } from '../../runtime/screen/types.js';
import { peerByToken } from '../federation-routes.js';
import { readPeerToken } from '../peer-tokens.js';
import { tokenFileOf } from '../../repositories/peers.js';
import { peerEndpointOf } from '../federation-client.js';
import { connectPeerWebSocket } from '../federation-ws-client.js';

/**
 * 联邦画面通道（同一路径两副面孔）：
 * - 带 `token`（对端 A 侧）：per-peer token 门 + 项目 scope 闸，直接进本地流；
 * - 带 `peerId`（观看端 B 侧）：dashboard 认证后出站连 A（指纹 pin），双向转发。
 */

export function isFederationScreenUpgrade(pathname: string): boolean {
  return pathname === '/federation/screen/ws' || pathname === '/federation/screen/signal';
}

export function federationScreenUpgradeHandler(
  deps: WeaveServerDeps,
): (req: IncomingMessage, socket: Duplex, head: Buffer) => void {
  return (req, socket, head) => {
    const url = (() => {
      try {
        return new URL(req.url ?? '/', 'http://localhost');
      } catch {
        return null;
      }
    })();
    const instanceId = url?.searchParams.get('instanceId') ?? '';
    const token = url?.searchParams.get('token') ?? '';
    const peerId = url?.searchParams.get('peerId') ?? '';
    const target = url?.searchParams.get('target') ?? '';
    const spec = url ? parseScreenTarget(target, instanceId) : null;
    const scopeRaw = url?.searchParams.get('scope') ?? '';
    if (spec && /^[A-Za-z0-9:_-]{1,120}$/.test(scopeRaw)) spec.scope = scopeRaw;
    if (!url || !spec) {
      reject(socket, 400);
      return;
    }

    if (token) {
      const peers = deps.peers;
      const row = peers ? peerByToken(peers, deps.peerTokensDir, token) : null;
      if (!row) {
        reject(socket, 403);
        return;
      }
      const projectId =
        spec.kind === 'instance'
          ? deps.agentInstances?.get(spec.instanceId)?.projectId
          : Number(url.searchParams.get('projectId'));
      if (!projectId || !deps.projects.getById(projectId)) {
        reject(socket, 404);
        return;
      }
      if (row.scopeProjects && !row.scopeProjects.includes(projectId)) {
        reject(socket, 403);
        return;
      }
      if (!acceptWebSocket(req, socket)) {
        reject(socket, 400);
        return;
      }
      if (head.length > 0) socket.write(head);
      serveScreen(deps, projectId, scopedTargetKeyOf(spec), spec, url.pathname, socket);
      return;
    }

    if (deps.auth && !deps.auth.isAuthenticated(req.headers)) {
      reject(socket, 401);
      return;
    }
    const peer = peerId ? deps.peers?.getById(peerId) : null;
    if (!peer || !peer.enabled) {
      reject(socket, 404);
      return;
    }
    const endpoint = peerEndpointOf(peer);
    const peerToken = deps.peerTokensDir ? readPeerToken(deps.peerTokensDir, peer.id, tokenFileOf)?.token : undefined;
    if (!endpoint || !peerToken) {
      reject(socket, 409);
      return;
    }
    if (!acceptWebSocket(req, socket)) {
      reject(socket, 400);
      return;
    }
    if (head.length > 0) socket.write(head);
    const query = new URLSearchParams();
    if (spec.kind === 'instance') query.set('instanceId', spec.instanceId);
    else {
      query.set('target', target);
      query.set('projectId', url.searchParams.get('projectId') ?? '');
    }
    if (spec.scope) query.set('scope', spec.scope);
    void relay(endpoint, peerToken, query.toString(), url.pathname, socket);
  };
}

async function relay(
  endpoint: NonNullable<ReturnType<typeof peerEndpointOf>>,
  token: string,
  query: string,
  pathname: string,
  socket: Duplex,
): Promise<void> {
  let closed = false;
  const finish = (): void => {
    if (closed) return;
    closed = true;
    socket.destroy();
  };
  let upstream: { sendText: (t: string) => void; close: () => void } | null = null;
  startReading(
    socket,
    (text) => upstream?.sendText(text),
    () => {
      upstream?.close();
      finish();
    },
  );
  socket.on('close', () => {
    upstream?.close();
    closed = true;
  });
  try {
    upstream = await connectPeerWebSocket(
      endpoint,
      `${pathname}?${query}&token=${encodeURIComponent(token)}`,
      token,
      {
        onText: (text) => {
          if (!socket.destroyed) writeText(socket, text);
        },
        onBinary: (data) => {
          // 浏览器端积压：丢帧（对端 ack 会把最新帧补上）。
          if (!socket.destroyed && socket.writableLength <= 4 * 1024 * 1024) writeBinary(socket, data);
        },
        onClose: () => {
          if (!socket.destroyed) {
            writeClose(socket, 1000);
            socket.end();
          }
        },
      },
    );
  } catch (e) {
    if (!socket.destroyed) {
      writeText(socket, JSON.stringify({ type: 'failed', error: e instanceof Error ? e.message : 'peer unreachable' }));
      writeClose(socket, 1011);
      socket.destroy();
    }
  }
}

function reject(socket: Duplex, status: number): void {
  const text = status === 401 ? 'Unauthorized' : status === 403 ? 'Forbidden' : status === 409 ? 'Conflict' : status === 404 ? 'Not Found' : 'Bad Request';
  socket.write(`HTTP/1.1 ${status} ${text}\r\n\r\n`);
  socket.destroy();
}
