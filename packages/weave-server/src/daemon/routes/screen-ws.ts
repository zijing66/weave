import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { randomUUID } from 'node:crypto';
import type { WeaveServerDeps } from '../server.js';
import { acceptWebSocket, startReading, writeBinary, writeClose, writeText } from '../../runtime/terminal/ws-frame.js';
import {
  ackViewer,
  attachViewer,
  captureFor,
  detachViewer,
  listCaptureWindows,
  selectCaptureWindow,
  setCaptureConfig,
  ScreenError,
} from '../../runtime/screen/registry.js';
import { WebRtcSession } from '../../runtime/screen/webrtc.js';
import type { BrowserCapture } from '../../runtime/screen/browser-capture.js';

/**
 * `/screen/ws?instanceId=…` JPEG 画面通道（只读）：下行二进制帧 + 文本状态，
 * 上行 `{"type":"ack"}` 背压与 `{"type":"config"}` 临时改档。认证与 HTTP 同一
 * 条 cookie 判据；projectId 从实例行取，不信 query。
 */

export function isScreenUpgrade(pathname: string): boolean {
  return pathname === '/screen/ws' || pathname === '/screen/signal';
}

export function screenUpgradeHandler(deps: WeaveServerDeps): (req: IncomingMessage, socket: Duplex, head: Buffer) => void {
  return (req, socket, head) => {
    const url = (() => {
      try {
        return new URL(req.url ?? '/', 'http://localhost');
      } catch {
        return null;
      }
    })();
    const instanceId = url?.searchParams.get('instanceId') ?? '';
    if (!url || !instanceId) {
      reject(socket, 400);
      return;
    }
    if (deps.auth && !deps.auth.isAuthenticated(req.headers)) {
      reject(socket, 401);
      return;
    }
    if (!acceptWebSocket(req, socket)) {
      reject(socket, 400);
      return;
    }
    if (head.length > 0) socket.write(head);
    serveScreen(deps, instanceId, url.pathname, socket);
  };
}

/** 已握手连接上的流本体（本地门与联邦门共用；调用方负责认证与归属）。 */
export function serveScreen(deps: WeaveServerDeps, instanceId: string, pathname: string, socket: Duplex): void {
  if (pathname === '/screen/signal') {
    void handleSignal(deps, instanceId, socket);
    return;
  }
  {
    const viewerId = randomUUID();
    let projectId: number | null = null;
    let closed = false;
    const finish = (): void => {
      if (closed) return;
      closed = true;
      if (projectId !== null) detachViewer(projectId, instanceId, viewerId);
    };

    const viewer = {
      id: viewerId,
      sendFrame: (jpeg: Buffer): boolean => {
        if (socket.destroyed) return false;
        if (socket.writableLength > 4 * 1024 * 1024) return false;
        writeBinary(socket, jpeg);
        return true;
      },
      sendStatus: (status: string, detail?: string): void => {
        if (!socket.destroyed) writeText(socket, JSON.stringify({ type: 'status', status, ...(detail ? { detail } : {}) }));
      },
      sendWindows: (windows: unknown): void => {
        if (!socket.destroyed) writeText(socket, JSON.stringify({ type: 'windows', windows }));
      },
      sendTier: (tier: unknown): void => {
        if (!socket.destroyed) writeText(socket, JSON.stringify({ type: 'tier', tier }));
      },
    };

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
        if (msg.type === 'ack' && projectId !== null) {
          ackViewer(projectId, instanceId, viewerId);
          return;
        }
        if (msg.type === 'windows' && projectId !== null) {
          void listCaptureWindows(projectId, instanceId)
            .then((windows) => viewer.sendWindows(windows))
            .catch((e) => {
              if (!socket.destroyed) writeText(socket, JSON.stringify({ type: 'error', error: e instanceof Error ? e.message : 'window list failed' }));
            });
          return;
        }
        if (msg.type === 'select-window' && projectId !== null && typeof msg.windowId === 'number') {
          void selectCaptureWindow(projectId, instanceId, msg.windowId).catch((e) => {
            if (!socket.destroyed) writeText(socket, JSON.stringify({ type: 'error', error: e instanceof Error ? e.message : 'window select failed' }));
          });
          return;
        }
        if (msg.type === 'config' && projectId !== null) {
          const patch = {
            ...(typeof msg.maxWidth === 'number' ? { maxWidth: msg.maxWidth } : {}),
            ...(typeof msg.quality === 'number' ? { quality: msg.quality } : {}),
            ...(typeof msg.fps === 'number' ? { fps: msg.fps } : {}),
          };
          void setCaptureConfig(projectId, instanceId, patch, msg.auto === true).catch((e) => {
            if (!socket.destroyed) writeText(socket, JSON.stringify({ type: 'error', error: e instanceof Error ? e.message : 'config failed' }));
          });
        }
      },
      finish,
    );
    socket.on('close', finish);

    // 归属解析走实例行（projectId 只信服务端）。
    const row = deps.agentInstances?.get(instanceId);
    if (!row) {
      viewer.sendStatus('failed', 'instance not found');
      writeClose(socket, 1008);
      socket.destroy();
      return;
    }
    projectId = row.projectId;
    void attachViewer(deps, row.projectId, instanceId, viewer)
      .then(({ status }) => viewer.sendStatus(status))
      .catch((e) => {
        const status = e instanceof ScreenError ? e.status : 502;
        viewer.sendStatus('failed', e instanceof Error ? e.message : 'attach failed');
        writeText(socket, JSON.stringify({ type: 'failed', status }));
        writeClose(socket, 1011);
        socket.destroy();
        finish();
      });
  }
}

/** WebRTC 信令路：页面 offer → Node answer，候选双向转发。 */
async function handleSignal(deps: WeaveServerDeps, instanceId: string, socket: Duplex): Promise<void> {
  const row = deps.agentInstances?.get(instanceId);
  if (!row) {
    reject(socket, 404);
    return;
  }
  const viewerId = randomUUID();
  let session: WebRtcSession | null = null;
  let closed = false;
  const send = (msg: Record<string, unknown>): void => {
    if (!socket.destroyed) writeText(socket, JSON.stringify(msg));
  };
  const finish = (): void => {
    if (closed) return;
    closed = true;
    session?.close();
    detachViewer(row.projectId, instanceId, viewerId);
  };
  startReading(
    socket,
    (text) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(text) as Record<string, unknown>;
      } catch {
        return;
      }
      session?.accept(msg as { type?: string; sdp?: string; candidate?: string; mid?: string });
    },
    finish,
  );
  socket.on('close', finish);

  try {
    const { status } = await attachViewer(deps, row.projectId, instanceId, {
      id: viewerId,
      sendFrame: () => true,
      sendStatus: (s, detail) => send({ type: 'status', status: s, ...(detail ? { detail } : {}) }),
    });
    send({ type: 'status', status });
    const found = captureFor(row.projectId, instanceId);
    if (!found) throw new Error('capture unavailable');
    if (found.source === 'desktop') throw new Error('desktop source uses the JPEG transport');
    session = new WebRtcSession(found.capture as BrowserCapture, send, (state) => send({ type: 'pcstate', state }));
    await session.start(found.settings.maxWidth, found.settings.fps);
  } catch (e) {
    session?.close();
    send({ type: 'failed', error: e instanceof Error ? e.message : 'webrtc failed' });
    writeClose(socket, 1011);
    socket.destroy();
    finish();
  }
}

function reject(socket: Duplex, status: number): void {
  const text = status === 401 ? 'Unauthorized' : status === 404 ? 'Not Found' : 'Bad Request';
  socket.write(`HTTP/1.1 ${status} ${text}\r\n\r\n`);
  socket.destroy();
}

/** 注册到 server（HTTP 与 TLS 两个监听各挂一份）。 */
export function attachScreenWebSocket(server: Server, deps: WeaveServerDeps): void {
  const handler = screenUpgradeHandler(deps);
  server.on('upgrade', handler);
}
