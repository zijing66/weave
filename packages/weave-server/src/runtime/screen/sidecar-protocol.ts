import { readdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { dataRoots } from '../../db/paths.js';

/** 桌面采集 sidecar 协议与端点账：控制走 loopback TCP NDJSON，帧走
 *  `[u32 LE 长度][u8 类型][载荷]`（0 = JSON，1 = JPEG）。 */

export const SIDECAR_PROTOCOL = 1;

export interface WindowInfo {
  id: number;
  title: string;
  pid?: number;
  minimized?: boolean;
  capturable?: boolean;
}

export interface SidecarEndpoint {
  pid?: number;
  port?: number;
  instanceId?: string;
  protocol?: number;
  startedAt?: number;
}

export interface SidecarMessage {
  type?: string;
  protocol?: number;
  code?: string;
  message?: string;
  window?: { id?: number; pid?: number; title?: string } | null;
  windows?: WindowInfo[];
  displays?: Array<{ id?: number; title?: string; primary?: boolean }>;
  candidates?: Array<{ id?: number; title?: string }>;
  state?: {
    rootPid?: number;
    selected?: { id?: number; pid?: number; title?: string } | null;
    candidates?: Array<{ id?: number; title?: string }>;
  };
}

export function sidecarError(msg: SidecarMessage, fallback: string): Error {
  const text = msg.message ?? fallback;
  return new Error(msg.code ? `${msg.code}: ${text}` : text);
}

/** 合成目标键带 `:`（`pid:123`），文件名先收成安全字符。 */
function fileSafe(id: string): string {
  return id.replace(/[^A-Za-z0-9._-]/g, '_');
}

function endpointFileOf(instanceId: string): string {
  return path.join(dataRoots().cache, 'screen', `${fileSafe(instanceId)}.json`);
}

/** 读端点账：缺文件/坏档 = null。 */
export function readSidecarEndpoint(instanceId: string): SidecarEndpoint | null {
  try {
    const ep = JSON.parse(readFileSync(endpointFileOf(instanceId), 'utf8')) as SidecarEndpoint;
    return typeof ep.port === 'number' && ep.port > 0 ? ep : null;
  } catch {
    return null;
  }
}

export function removeSidecarEndpoint(instanceId: string): void {
  try {
    rmSync(endpointFileOf(instanceId), { force: true });
  } catch {
    // ignore
  }
}

export async function waitForSidecarEndpoint(
  instanceId: string,
  timeoutMs: number,
): Promise<SidecarEndpoint | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ep = readSidecarEndpoint(instanceId);
    if (ep) return ep;
    await new Promise((r) => setTimeout(r, 100));
  }
  return null;
}

/** daemon 启动时清理失效的 sidecar 账：活着的可接管实例保留（热重载后由新 daemon 认领），死进程的档删掉。 */
export function reapOrphanSidecars(): void {
  const dir = path.join(dataRoots().cache, 'screen');
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    const file = path.join(dir, name);
    try {
      const ep = JSON.parse(readFileSync(file, 'utf8')) as SidecarEndpoint;
      if (ep.pid && ep.port) {
        try {
          process.kill(ep.pid, 0);
          continue;
        } catch {
          // 进程已死：删档
        }
      } else if (ep.pid) {
        try {
          process.kill(ep.pid, 0);
          process.kill(ep.pid);
        } catch {
          // 已死
        }
      }
    } catch {
      // 坏档
    }
    rmSync(file, { force: true });
  }
}

/** 帧解码器：按 `[u32 LE 长度][u8 类型][载荷]` 从字节流切帧（类型 1 = JPEG 帧，0 = JSON）。 */
export class SidecarFrameDecoder {
  private buf = Buffer.alloc(0);

  reset(): void {
    this.buf = Buffer.alloc(0);
  }

  push(
    chunk: Buffer,
    handlers: {
      onFrame: (jpeg: Buffer) => void;
      onMessage: (msg: SidecarMessage) => void;
    },
  ): void {
    this.buf = Buffer.concat([this.buf, chunk]);
    while (this.buf.length >= 5) {
      const len = this.buf.readUInt32LE(0);
      if (this.buf.length < 5 + len) return;
      const kind = this.buf[4]!;
      const payload = this.buf.subarray(5, 5 + len);
      this.buf = this.buf.subarray(5 + len);
      if (kind === 1) {
        handlers.onFrame(payload);
        continue;
      }
      handlers.onMessage(JSON.parse(payload.toString()) as SidecarMessage);
    }
  }
}
