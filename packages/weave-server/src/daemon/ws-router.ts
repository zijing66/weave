import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import type { WeaveServerDeps } from './server.js';
import { screenUpgradeHandler } from './routes/screen-ws.js';
import { federationScreenUpgradeHandler, isFederationScreenUpgrade } from './routes/federation-screen.js';
import { terminalUpgradeHandler, type ShareAccessVerifier } from '../runtime/terminal/ws-endpoint.js';
import type { TerminalGateway } from '../runtime/terminal/session-gateway.js';
import type { RuntimeSupervisor } from '../runtime/supervisor.js';
import type { AuthService } from './dashboard-auth.js';

/**
 * upgrade 路由唯一分派点：daemon 的全部 WS 端点在这里按路径分流，端点自身
 * 不再对别人的路径 404（HTTP 与 TLS 两个监听各挂一份）。
 */

export interface TerminalUpgradeDeps {
  auth?: AuthService;
  runtimeSupervisor?: RuntimeSupervisor;
  shareAuth?: ShareAccessVerifier;
  agentInstances?: { get(id: string): { harnessSessionId?: string } | null };
  gateway: TerminalGateway;
}

export function attachDaemonWebSockets(
  server: Server,
  deps: WeaveServerDeps,
  terminal?: TerminalUpgradeDeps,
): void {
  const screen = screenUpgradeHandler(deps);
  const fedScreen = federationScreenUpgradeHandler(deps);
  const terminalHandler = terminal ? terminalUpgradeHandler(terminal, terminal.gateway, rejectUpgrade) : null;
  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const path = pathOf(req);
    if (path === '/screen/ws' || path === '/screen/signal') {
      screen(req, socket, head);
      return;
    }
    if (isFederationScreenUpgrade(path)) {
      fedScreen(req, socket, head);
      return;
    }
    if (terminalHandler) {
      terminalHandler(req, socket, head);
      return;
    }
    rejectUpgrade(req, socket, head);
  });
}

function pathOf(req: IncomingMessage): string {
  try {
    return new URL(req.url ?? '/', 'http://localhost').pathname;
  } catch {
    return '';
  }
}

function rejectUpgrade(_req: IncomingMessage, socket: Duplex, _head?: Buffer): void {
  socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
  socket.destroy();
}
