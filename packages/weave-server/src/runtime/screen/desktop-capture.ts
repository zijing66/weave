import { spawn, type ChildProcess } from 'node:child_process';
import { appendFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { dataRoots } from '../../db/paths.js';
import type { CaptureConfig, CaptureStatus, ScreenCapture } from './types.js';

/**
 * 桌面源采集：spawn 内置 sidecar（scap），控制走 stdin JSON 行，帧走 stdout
 * `[u32 LE 长度][u8 类型][载荷]`（0 = JSON，1 = JPEG）。窗口定位在 sidecar 内
 * （按实例 pid 及其后代匹配），server 不碰平台 API。
 */

const PROTOCOL = 1;
const READY_MS = 2_000;
const SELECT_MS = 10_000;
const STDERR_RING = 8 * 1024;
const TICK_STALL = 3;
const TICK_DEAD = 5;

export interface WindowInfo {
  id: number;
  title: string;
  pid?: number;
}

interface SidecarMessage {
  type?: string;
  protocol?: number;
  code?: string;
  message?: string;
  window?: { id?: number; pid?: number; title?: string };
  windows?: WindowInfo[];
  candidates?: Array<{ id?: number; title?: string }>;
}

function sidecarError(msg: SidecarMessage, fallback: string): Error {
  const text = msg.message ?? fallback;
  return new Error(msg.code ? `${msg.code}: ${text}` : text);
}

/** 在跑的 sidecar 落一枚 pid 账（daemon 硬死后由启动扫描补杀）。 */
/** 合成目标键带 `:`（`pid:123`），文件名先收成安全字符。 */
function fileSafe(id: string): string {
  return id.replace(/[^A-Za-z0-9._-]/g, '_');
}

function pidFileOf(instanceId: string): string {
  return path.join(dataRoots().cache, 'screen', `${fileSafe(instanceId)}.json`);
}

function logFileOf(instanceId: string): string {
  return path.join(dataRoots().cache, 'logs', `screen-capture-${fileSafe(instanceId)}.log`);
}

/** daemon 启动时补杀上一轮残留的 sidecar（stdin EOF 自退之外的兜底）。 */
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
      const { pid } = JSON.parse(readFileSync(file, 'utf8')) as { pid?: number };
      if (pid) {
        try {
          process.kill(pid, 0);
          process.kill(pid);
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

export class DesktopCapture implements ScreenCapture {
  private child: ChildProcess | null = null;
  private buf = Buffer.alloc(0);
  private stderrTail = '';
  private config: CaptureConfig;
  private lastFrameAt = 0;
  private lastAckAt = 0;
  private missedTicks = 0;
  private exited = false;
  private windowGone = false;
  private waiters = new Map<string, { resolve: (msg: SidecarMessage) => void; reject: (e: Error) => void }>();

  constructor(
    private readonly binary: string,
    private readonly rootPid: number,
    private readonly instanceId: string,
    config: CaptureConfig,
    private readonly onFrame: (jpeg: Buffer) => void,
    private readonly onStatus: (status: CaptureStatus, detail?: string) => void,
    /** 自动定位命中多个窗口时上报其余候选（UI 的重选入口）。 */
    private readonly onCandidates?: (windows: WindowInfo[]) => void,
  ) {
    this.config = config;
  }

  async start(): Promise<void> {
    this.onStatus('starting');
    const child = spawn(this.binary, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    this.child = child;
    try {
      mkdirSync(path.dirname(pidFileOf(this.instanceId)), { recursive: true });
      writeFileSync(pidFileOf(this.instanceId), JSON.stringify({ pid: child.pid, instanceId: this.instanceId, startedAt: new Date().toISOString() }));
    } catch {
      // 账落不下不影响采集
    }
    child.stderr?.on('data', (d) => {
      this.stderrTail = (this.stderrTail + String(d)).slice(-STDERR_RING);
    });
    child.stdout?.on('data', (d) => this.onData(d as Buffer));
    child.once('exit', (code) => {
      this.exited = true;
      rmSync(pidFileOf(this.instanceId), { force: true });
      const detail =
        this.stderrTail.trim() ||
        (this.windowGone ? 'captured window is gone' : `sidecar exited (${code ?? 'signal'})`);
      if (this.stderrTail.trim() && code !== 0) {
        try {
          mkdirSync(path.dirname(logFileOf(this.instanceId)), { recursive: true });
          appendFileSync(logFileOf(this.instanceId), `[${new Date().toISOString()}] exit ${code}\n${this.stderrTail}\n`);
        } catch {
          // 日志写不下不影响失败面
        }
      }
      this.failWaiters(new Error(detail));
      this.onStatus('failed', detail);
    });

    const ready = await this.waitFor('ready', READY_MS);
    if (ready.type === 'error') throw sidecarError(ready, 'sidecar not ready');
    if (ready.protocol !== PROTOCOL) {
      throw new Error(`sidecar protocol ${ready.protocol ?? '?'} != ${PROTOCOL}`);
    }
    const selected = await this.select();
    if (selected.type === 'error') throw sidecarError(selected, 'window selection failed');
    if (selected.candidates && selected.candidates.length > 0) {
      this.onCandidates?.(
        selected.candidates
          .filter((c): c is { id: number; title?: string } => typeof c?.id === 'number')
          .map((c) => ({ id: c.id, title: c.title ?? '' })),
      );
    }
    this.onStatus('starting');
  }

  private select(windowId?: number): Promise<SidecarMessage> {
    const pending = this.waitFor('selected', SELECT_MS);
    this.send({ type: 'select', pid: this.rootPid, ...(windowId ? { windowId } : {}), ...this.config });
    return pending;
  }

  /** 该实例进程树的窗口清单（重选入口）。 */
  async listWindows(): Promise<WindowInfo[]> {
    const pending = this.waitFor('windows', SELECT_MS);
    this.send({ type: 'windows', pid: this.rootPid });
    const msg = await pending;
    return (msg.windows ?? []).filter((w): w is WindowInfo => typeof w?.id === 'number');
  }

  /** 换一个窗口重开采集（sidecar 内原地重启采集线程）。 */
  async selectWindow(windowId: number): Promise<void> {
    const msg = await this.select(windowId);
    if (msg.type === 'error') throw sidecarError(msg, 'window selection failed');
    this.windowGone = false;
    this.onStatus('starting');
  }

  private waitFor(type: string, timeoutMs: number): Promise<SidecarMessage> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.delete(type);
        reject(new Error(`sidecar ${type} timed out`));
      }, timeoutMs);
      this.waiters.set(type, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
    });
  }

  private failWaiters(err: Error): void {
    for (const w of this.waiters.values()) w.reject(err);
    this.waiters.clear();
  }

  private send(msg: Record<string, unknown>): void {
    if (this.child?.stdin?.writable) this.child.stdin.write(`${JSON.stringify(msg)}\n`);
  }

  private onData(chunk: Buffer): void {
    this.buf = Buffer.concat([this.buf, chunk]);
    while (this.buf.length >= 5) {
      const len = this.buf.readUInt32LE(0);
      if (this.buf.length < 5 + len) return;
      const kind = this.buf[4]!;
      const payload = this.buf.subarray(5, 5 + len);
      this.buf = this.buf.subarray(5 + len);
      if (kind === 1) {
        this.lastFrameAt = Date.now();
        this.lastAckAt = Date.now();
        this.onFrame(payload);
        continue;
      }
      this.onMessage(JSON.parse(payload.toString()) as SidecarMessage);
    }
  }

  private onMessage(msg: SidecarMessage): void {
    if (msg.type === 'error') {
      const pending = [...this.waiters.values()];
      this.waiters.clear();
      for (const w of pending) w.resolve(msg);
      return;
    }
    if (msg.type === 'ready' || msg.type === 'selected' || msg.type === 'windows') {
      const w = this.waiters.get(msg.type);
      if (w) {
        this.waiters.delete(msg.type);
        w.resolve(msg);
      }
      if (msg.type === 'selected' && !w && msg.candidates && msg.candidates.length > 0) {
        this.onCandidates?.(
          msg.candidates
            .filter((c): c is { id: number; title?: string } => typeof c?.id === 'number')
            .map((c) => ({ id: c.id, title: c.title ?? '' })),
        );
      }
      return;
    }
    if (msg.type === 'tick') {
      this.missedTicks = 0;
      return;
    }
    if (msg.type === 'window-gone') {
      this.windowGone = true;
      this.onStatus('stalled', 'captured window is gone');
    }
  }

  /** 心跳缺失由 registry 的周期检查驱动（sidecar 每 2s 一拍 tick）。 */
  checkTicks(): void {
    if (this.exited) return;
    this.missedTicks += 1;
    if (this.missedTicks === TICK_STALL) this.onStatus('stalled', 'sidecar heartbeat missing');
    if (this.missedTicks >= TICK_DEAD) {
      this.onStatus('failed', 'sidecar heartbeat lost');
      void this.destroy();
    }
  }

  async pause(): Promise<void> {
    this.send({ type: 'pause' });
  }

  async resume(): Promise<void> {
    if (this.exited) return;
    this.send({ type: 'resume' });
  }

  async setConfig(patch: Partial<CaptureConfig>): Promise<void> {
    this.config = { ...this.config, ...patch };
    this.send({ type: 'config', ...this.config });
  }

  async destroy(): Promise<void> {
    const child = this.child;
    this.child = null;
    if (!child || child.exitCode !== null) return;
    if (child.stdin?.writable) child.stdin.write(`${JSON.stringify({ type: 'shutdown' })}\n`);
    await new Promise((r) => setTimeout(r, 1_000));
    if (child.exitCode === null) child.kill();
    await new Promise((r) => setTimeout(r, 300));
    if (child.exitCode === null) child.kill('SIGKILL');
  }

  get lastFrameAgeMs(): number {
    return this.lastFrameAt === 0 ? Number.POSITIVE_INFINITY : Date.now() - this.lastFrameAt;
  }

  get lastAckAgeMs(): number {
    return this.lastAckAt === 0 ? Number.POSITIVE_INFINITY : Date.now() - this.lastAckAt;
  }
}
