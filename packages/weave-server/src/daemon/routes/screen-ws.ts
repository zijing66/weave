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
import { scopedTargetKeyOf, type ScreenTargetSpec } from '../../runtime/screen/types.js';

/**
 * `/screen/ws?instanceId=…` JPEG 画面通道（只读）：下行二进制帧 + 文本状态，
 * 上行 `{"type":"ack"}` 背压与 `{"type":"config"}` 临时改档。认证与 HTTP 同一
 * 条 cookie 判据；projectId 从实例行取，不信 query。
 */

export function isScreenUpgrade(pathname: string): boolean {
  return pathname === '/screen/ws' || pathname === '/screen/signal';
}

/** `target` 形：`pid:<pid>` / `pid:<pid>:<windowId>` / `cdp:<port>` / `url:<encoded>` / `desktop` / `desktop:<displayId>`；缺省回落 instanceId。 */
export function parseScreenTarget(raw: string, instanceId: string): ScreenTargetSpec | null {
  if (raw === 'desktop') return { kind: 'desktop' };
  if (raw.startsWith('desktop:')) {
    const displayId = Number(raw.slice(8));
    return Number.isInteger(displayId) && displayId >= 0 ? { kind: 'desktop', displayId } : null;
  }
  if (raw.startsWith('pid:')) {
    const [pidRaw, windowRaw] = raw.slice(4).split(':');
    const pid = Number(pidRaw);
    if (!Number.isInteger(pid) || pid <= 0) return null;
    if (windowRaw !== undefined) {
      const windowId = Number(windowRaw);
      if (!Number.isInteger(windowId) || windowId <= 0) return null;
      return { kind: 'pid', pid, windowId };
    }
    return { kind: 'pid', pid };
  }
  if (raw.startsWith('cdp:')) {
    const port = Number(raw.slice(4));
    return Number.isInteger(port) && port > 0 && port < 65536 ? { kind: 'cdp', port } : null;
  }
  if (raw.startsWith('url:')) {
    const url = raw.slice(4);
    return url ? { kind: 'url', url } : null;
  }
  return instanceId ? { kind: 'instance', instanceId } : null;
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
    const spec = url ? parseScreenTarget(url.searchParams.get('target') ?? '', instanceId) : null;
    const scopeRaw = url?.searchParams.get('scope') ?? '';
    if (spec && /^[A-Za-z0-9:_-]{1,120}$/.test(scopeRaw)) spec.scope = scopeRaw;
    if (!url || !spec) {
      reject(socket, 400);
      return;
    }
    if (deps.auth && !deps.auth.isAuthenticated(req.headers)) {
      reject(socket, 401);
      return;
    }
    // 归属解析：实例目标信实例行，其余信 query 里的 projectId（存在性现查）；0 = 全机目标。
    let projectId: number;
    if (spec.kind === 'instance') {
      projectId = deps.agentInstances?.get(spec.instanceId)?.projectId ?? 0;
      if (!projectId || !deps.projects.getById(projectId)) {
        reject(socket, 404);
        return;
      }
    } else {
      const raw = Number(url.searchParams.get('projectId') ?? 0);
      projectId = Number.isInteger(raw) && raw > 0 ? raw : 0;
      if (projectId > 0 && !deps.projects.getById(projectId)) {
        reject(socket, 404);
        return;
      }
    }
    if (!acceptWebSocket(req, socket)) {
      reject(socket, 400);
      return;
    }
    if (head.length > 0) socket.write(head);
    serveScreen(deps, projectId, scopedTargetKeyOf(spec), spec, url.pathname, socket);
  };
}

/** 已握手连接上的流本体（本地门与联邦门共用；调用方负责认证与归属）。 */
export function serveScreen(
  deps: WeaveServerDeps,
  projectId: number,
  key: string,
  spec: ScreenTargetSpec,
  pathname: string,
  socket: Duplex,
): void {
  if (pathname === '/screen/signal') {
    void handleSignal(deps, projectId, key, spec, socket);
    return;
  }
  {
    const viewerId = randomUUID();
    let closed = false;
    const finish = (): void => {
      if (closed) return;
      closed = true;
      detachViewer(projectId, key, viewerId);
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
        if (msg.type === 'ack') {
          ackViewer(projectId, key, viewerId);
          return;
        }
        if (msg.type === 'windows') {
          void listCaptureWindows(projectId, key)
            .then((windows) => viewer.sendWindows(windows))
            .catch((e) => {
              if (!socket.destroyed) writeText(socket, JSON.stringify({ type: 'error', error: e instanceof Error ? e.message : 'window list failed' }));
            });
          return;
        }
        if (msg.type === 'select-window' && typeof msg.windowId === 'number') {
          void selectCaptureWindow(projectId, key, msg.windowId).catch((e) => {
            if (!socket.destroyed) writeText(socket, JSON.stringify({ type: 'error', error: e instanceof Error ? e.message : 'window select failed' }));
          });
          return;
        }
        if (msg.type === 'config') {
          const patch = {
            ...(typeof msg.maxWidth === 'number' ? { maxWidth: msg.maxWidth } : {}),
            ...(typeof msg.quality === 'number' ? { quality: msg.quality } : {}),
            ...(typeof msg.fps === 'number' ? { fps: msg.fps } : {}),
          };
          void setCaptureConfig(projectId, key, patch, msg.auto === true).catch((e) => {
            if (!socket.destroyed) writeText(socket, JSON.stringify({ type: 'error', error: e instanceof Error ? e.message : 'config failed' }));
          });
        }
      },
      finish,
    );
    socket.on('close', finish);

    void attachViewer(deps, projectId, key, spec, viewer)
      .then(({ status }) => {
        if (closed) {
          detachViewer(projectId, key, viewerId);
          return;
        }
        viewer.sendStatus(status);
      })
      .catch((e) => {
        const status = e instanceof ScreenError ? e.status : 502;
        viewer.sendStatus('failed', e instanceof Error ? e.message : 'attach failed');
        writeText(socket, JSON.stringify({ type: 'failed', status }));
        writeClose(socket, 1011);
        socket.end();
        finish();
      });
  }
}

/** WebRTC 信令路：页面 offer → Node answer，候选双向转发。 */
async function handleSignal(
  deps: WeaveServerDeps,
  projectId: number,
  key: string,
  spec: ScreenTargetSpec,
  socket: Duplex,
): Promise<void> {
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
    detachViewer(projectId, key, viewerId);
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
    const { status } = await attachViewer(deps, projectId, key, spec, {
      id: viewerId,
      sendFrame: () => true,
      sendStatus: (s, detail) => send({ type: 'status', status: s, ...(detail ? { detail } : {}) }),
    });
    if (closed) {
      detachViewer(projectId, key, viewerId);
      return;
    }
    send({ type: 'status', status });
    const found = captureFor(projectId, key);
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
