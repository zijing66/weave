import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import type { AuthService } from '../../daemon/dashboard-auth.js';
import { acceptWebSocket, startReading, writeClose, writeText } from './ws-frame.js';
import type { TerminalGateway } from './session-gateway.js';
import type { RuntimeSupervisor } from '../supervisor.js';
import { chunkByUtf8Bytes, STDIN_CHUNK_BYTES, STDIN_CHUNK_GAP_MS } from '../headless-terminal.js';
import { randomUUID } from 'node:crypto';

/**
 * `/terminals/ws` WebSocket 端点（B3）：浏览器 WS 自动带 cookie，认证判据与
 * HTTP/SSE 同一条（isAuthenticated）。协议 = NDJSON over WS：
 *
 * - 客户端首帧 `{"type":"attach","instanceId":…,"lastSequence":…,"mode":…}`
 * - 下行 `terminal.output` / `terminal.gap` / `attached` / `lease.*`
 * - 上行 `stdin`（须持 Lease）/ `resize`（须持 Lease）/ `heartbeat` / `release` / `detach`
 */

/** 分享访客凭据缝：请求头 → 绑定的 { shareId, sessionId }（无效 = null）。 */
export interface ShareAccessVerifier {
  (headers: IncomingMessage['headers']): { shareId: string; sessionId: string } | null;
}

export function attachTerminalWebSocket(
  server: Server,
  deps: {
    auth?: AuthService;
    runtimeSupervisor?: RuntimeSupervisor;
    /** 分享访客的只读观察通道（缺省 = 无凭据的连接一律 401）。 */
    shareAuth?: ShareAccessVerifier;
    /** agent_instances 仓储（share attach 的归属校验读会话绑定）。 */
    agentInstances?: { get(id: string): { harnessSessionId?: string } | null };
  },
  gateway: TerminalGateway,
): void {
  server.on('upgrade', terminalUpgradeHandler(deps, gateway));
}

/** upgrade 监听本体：HTTP 与 TLS 两个监听各挂同一份（TLS 是独立 server 实例，
 *  没挂的会把 WS upgrade 当普通请求回落 SPA——2026-11-20 B4 实测）。 */
export function terminalUpgradeHandler(
  deps: {
    auth?: AuthService;
    runtimeSupervisor?: RuntimeSupervisor;
    shareAuth?: ShareAccessVerifier;
    agentInstances?: { get(id: string): { harnessSessionId?: string } | null };
  },
  gateway: TerminalGateway,
  /** 不是本端点的 upgrade：交给路由链的下一环（缺省 404）。 */
  onFallback?: (req: IncomingMessage, socket: Duplex, head: Buffer) => void,
): (req: IncomingMessage, socket: Duplex, head: Buffer) => void {
  return (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const url = (() => {
      try {
        return new URL(req.url ?? '/', 'http://localhost');
      } catch {
        return null;
      }
    })();
    if (!url || url.pathname !== '/terminals/ws') {
      if (onFallback) {
        onFallback(req, socket, head);
        return;
      }
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }
    if (deps.auth && !deps.auth.isAuthenticated(req.headers)) {
      // 分享访客的只读观察通道：share cookie 有效即放行（连接内强制 readonly、
      // 只能 attach 分享会话自己的实例）。
      const share = deps.shareAuth?.(req.headers) ?? null;
      if (!share) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }
      if (!acceptWebSocket(req, socket)) {
        socket.destroy();
        return;
      }
      if (head.length > 0) socket.write(head);
      const shareSessionId = share.sessionId;
      const shareClientId = randomUUID();
      let shareAttached = false;
      startReading(
        socket,
        (text) => {
          let msg: Record<string, unknown>;
          try {
            msg = JSON.parse(text) as Record<string, unknown>;
          } catch {
            writeClose(socket, 1003);
            socket.destroy();
            return;
          }
          const shareInstanceId = String(msg.instanceId ?? '');
          switch (msg.type) {
            case 'attach': {
              if (shareAttached || !shareInstanceId) {
                writeText(socket, JSON.stringify({ type: 'error', error: shareAttached ? 'already attached' : 'instanceId required' }));
                return;
              }
              shareAttached = true;
              const send = (t: string) =>
                !socket.destroyed && socket.writableLength <= 8 * 1024 * 1024 && (writeText(socket, t), true);
              // 归属校验：实例的 harnessSessionId 必须等于分享的会话（真相在
              // daemon 侧 agent_instances 表——Host 摘要不带会话绑定）；对不上
              // 致命 error 退场（不装「已连接」）。
              void (async () => {
                try {
                  const bound = deps.agentInstances?.get(shareInstanceId);
                  if (bound?.harnessSessionId !== shareSessionId) {
                    send(JSON.stringify({ type: 'error', error: 'instance not in shared session', fatal: true }));
                    gateway.detach(shareClientId);
                    socket.destroy();
                    return;
                  }
                } catch {
                  // 仓储不可达：不拦（正常重放路径）
                }
              })();
              gateway.attach(send, {
                clientId: shareClientId,
                instanceId: shareInstanceId,
                lastSequence: typeof msg.lastSequence === 'number' ? msg.lastSequence : undefined,
                cols: typeof msg.cols === 'number' ? msg.cols : 80,
                rows: typeof msg.rows === 'number' ? msg.rows : 24,
                mode: 'readonly',
              });
              return;
            }
            case 'stdin':
            case 'resize':
            case 'request_control': {
              writeText(socket, JSON.stringify({ type: 'error', error: 'readonly share connection' }));
              return;
            }
            case 'detach': {
              gateway.detach(shareClientId);
              return;
            }
            default:
              return;
          }
        },
        () => gateway.detach(shareClientId),
      );
      return;
    }
    if (!acceptWebSocket(req, socket)) {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return;
    }
    if (head.length > 0) socket.write(head); // 遗留缓冲（正常为空）
    const clientId = randomUUID();
    let attached = false;
    startReading(
      socket,
      (text) => {
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(text) as Record<string, unknown>;
        } catch {
          writeClose(socket, 1003);
          socket.destroy();
          return;
        }
        const instanceId = String(msg.instanceId ?? '');
        switch (msg.type) {
          case 'attach': {
            if (attached || !instanceId) {
              writeText(socket, JSON.stringify({ type: 'error', error: attached ? 'already attached' : 'instanceId required' }));
              return;
            }
            attached = true;
            // 下行经 WS 帧（Gateway 不懂传输——send 注入）；背压 = 可写缓冲超限
            const send = (text: string) =>
              !socket.destroyed && socket.writableLength <= 8 * 1024 * 1024 && (writeText(socket, text), true);
            gateway.attach(send, {
              clientId,
              instanceId,
              lastSequence: typeof msg.lastSequence === 'number' ? msg.lastSequence : undefined,
              cols: typeof msg.cols === 'number' ? msg.cols : 80,
              rows: typeof msg.rows === 'number' ? msg.rows : 24,
              mode: msg.mode === 'interactive' ? 'interactive' : 'readonly',
            });
            return;
          }
          case 'stdin': {
            if (!instanceId) return;
            const data = String(msg.data ?? '');
            if (!gateway.canWrite(instanceId, clientId)) {
              writeText(socket, JSON.stringify({ type: 'error', error: 'no input lease — request control first' }));
              return;
            }
            // 大包分块（2026-11-25）：浏览器 xterm 粘贴超长文本一次整包到达，
            // ConPTY 输入缓冲会翻丢前段（与 headless sendText 同一根因）——按
            // UTF-8 切块逐枪写、块间让拍。数据先全收再写，读循环不被阻塞。
            const chunks = chunkByUtf8Bytes(data, STDIN_CHUNK_BYTES);
            if (chunks.length === 1) {
              void deps.runtimeSupervisor?.sendStdin(instanceId, data).catch(() => {});
              return;
            }
            void (async () => {
              for (const chunk of chunks) {
                await deps.runtimeSupervisor?.sendStdin(instanceId, chunk).catch(() => {});
                await new Promise((r) => setTimeout(r, STDIN_CHUNK_GAP_MS));
              }
            })();
            return;
          }
          case 'resize': {
            if (!instanceId) return;
            if (!gateway.canWrite(instanceId, clientId)) return;
            void deps.runtimeSupervisor
              ?.resize(instanceId, Number(msg.cols ?? 80), Number(msg.rows ?? 24))
              .catch(() => {});
            return;
          }
          case 'request_control': {
            if (!instanceId) return;
            const lease = gateway.requestControl(instanceId, clientId);
            writeText(socket, JSON.stringify({ type: lease ? 'lease.granted' : 'lease.denied', instanceId, ...(lease ? { leaseId: lease.leaseId, expiresAt: lease.expiresAt } : {}) }));
            return;
          }
          case 'heartbeat': {
            if (!instanceId) return;
            gateway.heartbeatLease(instanceId, clientId, String(msg.leaseId ?? ''));
            return;
          }
          case 'release': {
            if (!instanceId) return;
            gateway.releaseControl(instanceId, clientId);
            return;
          }
          case 'detach': {
            gateway.detach(clientId);
            return;
          }
          default:
            return; // 未知消息忽略（前向兼容）
        }
      },
      () => gateway.detach(clientId),
    );
  };
}
