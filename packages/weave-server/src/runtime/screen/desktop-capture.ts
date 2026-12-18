import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import { getAuthPath, getDataDir } from '../../db/paths.js';
import { spawnOutsideJob } from '../../daemon/spawn-outside-job.js';
import { emitScreenLifecycle } from './lifecycle.js';
import type { CaptureConfig, CaptureStatus, ScreenCapture } from './types.js';
import {
  SIDECAR_PROTOCOL,
  SidecarFrameDecoder,
  readSidecarEndpoint,
  removeSidecarEndpoint,
  sidecarError,
  waitForSidecarEndpoint,
  type SidecarMessage,
  type WindowInfo,
} from './sidecar-protocol.js';

export { reapOrphanSidecars, type WindowInfo } from './sidecar-protocol.js';

/**
 * 桌面源采集：sidecar 是独立于 daemon 的常驻进程（WMI 断链 spawn，热重载后由
 * 新 daemon 接管），控制走 loopback TCP NDJSON，帧走
 * `[u32 LE 长度][u8 类型][载荷]`（0 = JSON，1 = JPEG）。窗口定位在 sidecar 内
 * （按实例 pid 及其后代匹配），server 不碰平台 API。
 */

const READY_MS = 2_000;
const SELECT_MS = 20_000;
const TICK_STALL = 3;
const TICK_DEAD = 5;
const SPAWN_WAIT_MS = 8_000;
const RECONNECT_ATTEMPTS = 5;
const IDLE_EXIT_MS = 60_000;
const FIRST_FRAME_MS = 10_000;

export class DesktopCapture implements ScreenCapture {
  private socket: Socket | null = null;
  private readonly decoder = new SidecarFrameDecoder();
  private config: CaptureConfig;
  private lastFrameAt = 0;
  private lastAckAt = 0;
  private missedTicks = 0;
  private destroyed = false;
  private established = false;
  private windowGone = false;
  private fatalError: string | null = null;
  private reconnecting = false;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private firstFrameTimer: NodeJS.Timeout | null = null;
  private streaming = false;
  private endpointPid: number | null = null;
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
    private readonly displayId?: number,
    private windowId?: number,
  ) {
    this.config = config;
  }

  private clearFirstFrameTimer(): void {
    if (this.firstFrameTimer) {
      clearTimeout(this.firstFrameTimer);
      this.firstFrameTimer = null;
    }
  }

  private armFirstFrameTimer(): void {
    this.clearFirstFrameTimer();
    if (this.destroyed || this.streaming) return;
    this.firstFrameTimer = setTimeout(() => {
      this.firstFrameTimer = null;
      if (!this.destroyed && !this.streaming) {
        this.onStatus('failed', 'capture-failed: no frames received');
      }
    }, FIRST_FRAME_MS);
    this.firstFrameTimer.unref();
  }

  async start(): Promise<void> {
    this.fatalError = null;
    this.onStatus('starting');
    let ready: SidecarMessage | null = null;
    let adopted = false;
    const existing = readSidecarEndpoint(this.instanceId);
    if (existing?.port) {
      try {
        const socket = await this.connectSocket(existing.port, 800);
        ready = await this.handshake(socket);
        if (ready.type === 'error') throw sidecarError(ready, 'sidecar not ready');
        if (ready.protocol !== SIDECAR_PROTOCOL) {
          throw new Error(`sidecar protocol ${ready.protocol ?? '?'} != ${SIDECAR_PROTOCOL}`);
        }
        adopted = true;
        this.endpointPid = existing.pid ?? null;
        emitScreenLifecycle({ type: 'adopt', instanceId: this.instanceId, pid: existing.pid });
      } catch {
        ready = null;
        removeSidecarEndpoint(this.instanceId);
      }
    }
    if (!ready) {
      await this.spawnSidecar();
      const ep = await waitForSidecarEndpoint(this.instanceId, SPAWN_WAIT_MS);
      if (!ep?.port) throw new Error('sidecar did not publish endpoint');
      this.endpointPid = ep.pid ?? null;
      emitScreenLifecycle({ type: 'spawn', instanceId: this.instanceId, pid: ep.pid });
      const socket = await this.connectSocket(ep.port, 2_000);
      ready = await this.handshake(socket);
      if (ready.type === 'error') throw sidecarError(ready, 'sidecar not ready');
      if (ready.protocol !== SIDECAR_PROTOCOL) {
        throw new Error(`sidecar protocol ${ready.protocol ?? '?'} != ${SIDECAR_PROTOCOL}`);
      }
    }
    emitScreenLifecycle({ type: 'ready', instanceId: this.instanceId, adopted });
    this.send({ type: 'config', ...this.config });
    this.send({ type: 'resume' });
    const state = ready.state;
    const selected = state?.selected;
    if (adopted && state?.rootPid === this.rootPid && selected) {
      this.windowGone = false;
      this.emitCandidates(state.candidates);
      emitScreenLifecycle({ type: 'selected', instanceId: this.instanceId, window: selected });
      this.established = true;
      this.armFirstFrameTimer();
      if (!this.streaming) this.onStatus('starting');
      return;
    }
    const selectedMsg = await this.select();
    if (selectedMsg.type === 'error') throw sidecarError(selectedMsg, 'window selection failed');
    if (this.fatalError) throw new Error(this.fatalError);
    this.established = true;
    this.armFirstFrameTimer();
    if (!this.streaming) this.onStatus('starting');
  }

  private async spawnSidecar(): Promise<void> {
    const args = ['--data-dir', getDataDir(), '--id', this.instanceId];
    const launched = await spawnOutsideJob(this.binary, args);
    if (launched) return;
    const child = spawn(this.binary, args, { detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', () => {});
    child.unref();
  }

  private connectSocket(port: number, timeoutMs: number): Promise<Socket> {
    return new Promise((resolve, reject) => {
      const socket = connect({ host: '127.0.0.1', port });
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error('sidecar connect timeout'));
      }, timeoutMs);
      socket.once('connect', () => {
        clearTimeout(timer);
        resolve(socket);
      });
      socket.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
  }

  private localToken(): string {
    try {
      const auth = JSON.parse(readFileSync(getAuthPath(), 'utf8')) as { localToken?: string };
      if (auth.localToken) return auth.localToken;
    } catch {
      // fallthrough
    }
    throw new Error('auth.json missing localToken');
  }

  private async handshake(socket: Socket): Promise<SidecarMessage> {
    this.socket = socket;
    this.decoder.reset();
    socket.on('data', (chunk: Buffer) => this.onData(chunk));
    const onGone = (): void => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.failWaiters(new Error('sidecar disconnected'));
      if (this.established) this.handleSocketGone();
    };
    socket.on('close', onGone);
    socket.on('error', onGone);
    const pending = this.waitFor('ready', READY_MS);
    socket.write(`${JSON.stringify({ type: 'hello', token: this.localToken(), protocol: SIDECAR_PROTOCOL })}\n`);
    try {
      return await pending;
    } catch (e) {
      if (this.socket === socket) this.socket = null;
      try {
        socket.destroy();
      } catch {
        // ignore
      }
      throw e;
    }
  }

  private handleSocketGone(): void {
    if (this.destroyed) return;
    this.clearFirstFrameTimer();
    this.streaming = false;
    if (this.windowGone) {
      const detail = 'captured window is gone';
      this.onStatus('failed', detail);
      emitScreenLifecycle({ type: 'failed', instanceId: this.instanceId, detail });
      emitScreenLifecycle({ type: 'exit', instanceId: this.instanceId });
      return;
    }
    emitScreenLifecycle({ type: 'disconnected', instanceId: this.instanceId });
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.destroyed || this.reconnecting) return;
    this.reconnecting = true;
    const tryOnce = async (attempt: number): Promise<void> => {
      if (this.destroyed) {
        this.reconnecting = false;
        return;
      }
      this.fatalError = null;
      emitScreenLifecycle({ type: 'reconnecting', instanceId: this.instanceId, attempt });
      const ep = readSidecarEndpoint(this.instanceId);
      if (ep?.port) {
        try {
          const socket = await this.connectSocket(ep.port, 1_000);
          const ready = await this.handshake(socket);
          if (this.destroyed) {
            if (this.socket === socket) this.socket = null;
            socket.destroy();
            this.reconnecting = false;
            return;
          }
          if (ready.type === 'error') throw sidecarError(ready, 'sidecar not ready');
          if (ready.protocol !== SIDECAR_PROTOCOL) {
            throw new Error(`sidecar protocol ${ready.protocol ?? '?'} != ${SIDECAR_PROTOCOL}`);
          }
          this.reconnecting = false;
          this.windowGone = false;
          this.missedTicks = 0;
          this.streaming = false;
          this.send({ type: 'config', ...this.config });
          this.send({ type: 'resume' });
          const state = ready.state;
          if (state?.rootPid === this.rootPid && state.selected) {
            this.emitCandidates(state.candidates);
            emitScreenLifecycle({ type: 'selected', instanceId: this.instanceId, window: state.selected });
          } else {
            this.send({
              type: 'select',
              pid: this.rootPid,
              ...(this.windowId !== undefined ? { windowId: this.windowId } : {}),
              ...(this.displayId !== undefined ? { displayId: this.displayId } : {}),
              ...this.config,
            });
          }
          emitScreenLifecycle({ type: 'reconnected', instanceId: this.instanceId });
          this.armFirstFrameTimer();
          this.onStatus('starting');
          return;
        } catch {
          // 下一拍重试
        }
      }
      if (this.destroyed) {
        this.reconnecting = false;
        return;
      }
      if (attempt >= RECONNECT_ATTEMPTS) {
        this.reconnecting = false;
        const detail = this.windowGone ? 'captured window is gone' : 'sidecar disconnected';
        this.onStatus('failed', detail);
        emitScreenLifecycle({ type: 'failed', instanceId: this.instanceId, detail });
        emitScreenLifecycle({ type: 'exit', instanceId: this.instanceId });
        return;
      }
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null;
        void tryOnce(attempt + 1);
      }, 500 * 2 ** (attempt - 1));
      this.reconnectTimer.unref();
    };
    void tryOnce(1);
  }

  private emitCandidates(candidates?: Array<{ id?: number; title?: string }>): void {
    if (!candidates || candidates.length === 0) return;
    this.onCandidates?.(
      candidates
        .filter((c): c is { id: number; title?: string } => typeof c?.id === 'number')
        .map((c) => ({ id: c.id, title: c.title ?? '' })),
    );
  }

  private select(windowId?: number): Promise<SidecarMessage> {
    const pending = this.waitFor('selected', SELECT_MS);
    const targetWindow = windowId ?? this.windowId;
    this.send({
      type: 'select',
      pid: this.rootPid,
      ...(targetWindow !== undefined ? { windowId: targetWindow } : {}),
      ...(this.displayId !== undefined ? { displayId: this.displayId } : {}),
      ...this.config,
    });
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
    this.fatalError = null;
    this.streaming = false;
    this.clearFirstFrameTimer();
    this.windowId = windowId;
    const msg = await this.select(windowId);
    if (msg.type === 'error') throw sidecarError(msg, 'window selection failed');
    if (this.fatalError) throw new Error(this.fatalError);
    this.windowGone = false;
    this.armFirstFrameTimer();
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
    if (this.socket && !this.socket.destroyed) this.socket.write(`${JSON.stringify(msg)}\n`);
  }

  private onData(chunk: Buffer): void {
    this.decoder.push(chunk, {
      onFrame: (payload) => {
        this.lastFrameAt = Date.now();
        this.lastAckAt = Date.now();
        if (!this.streaming) {
          this.streaming = true;
          this.clearFirstFrameTimer();
          this.onStatus('streaming');
        }
        this.onFrame(payload);
      },
      onMessage: (msg) => this.onMessage(msg),
    });
  }

  private onMessage(msg: SidecarMessage): void {
    if (msg.type === 'error') {
      const detail = msg.message ?? msg.code ?? 'capture failed';
      const pending = [...this.waiters.values()];
      this.waiters.clear();
      if (pending.length > 0) {
        for (const w of pending) w.resolve(msg);
      } else {
        this.clearFirstFrameTimer();
        this.streaming = false;
        this.fatalError = detail;
        this.onStatus('failed', detail);
        emitScreenLifecycle({ type: 'failed', instanceId: this.instanceId, detail });
      }
      return;
    }
    if (msg.type === 'ready' || msg.type === 'selected' || msg.type === 'windows') {
      const w = this.waiters.get(msg.type);
      if (w) {
        this.waiters.delete(msg.type);
        w.resolve(msg);
      }
      if (msg.type === 'selected') {
        this.windowGone = false;
        this.emitCandidates(msg.candidates);
        if (msg.window) {
          emitScreenLifecycle({ type: 'selected', instanceId: this.instanceId, window: msg.window });
        }
      }
      return;
    }
    if (msg.type === 'tick') {
      this.missedTicks = 0;
      return;
    }
    if (msg.type === 'window-gone') {
      this.windowGone = true;
      emitScreenLifecycle({ type: 'window-gone', instanceId: this.instanceId });
      this.onStatus('stalled', 'captured window is gone');
    }
  }

  /** 心跳缺失由 registry 的周期检查驱动（sidecar 每 2s 一拍 tick）。 */
  checkTicks(): void {
    if (this.destroyed || !this.socket || this.reconnecting) return;
    this.missedTicks += 1;
    if (this.missedTicks === TICK_STALL) {
      this.onStatus('stalled', 'sidecar heartbeat missing');
      emitScreenLifecycle({ type: 'stalled', instanceId: this.instanceId, detail: 'sidecar heartbeat missing' });
    }
    if (this.missedTicks >= TICK_DEAD) {
      this.onStatus('failed', 'sidecar heartbeat lost');
      emitScreenLifecycle({ type: 'failed', instanceId: this.instanceId, detail: 'sidecar heartbeat lost' });
      emitScreenLifecycle({ type: 'exit', instanceId: this.instanceId });
      void this.destroy();
    }
  }

  async pause(): Promise<void> {
    this.send({ type: 'pause' });
  }

  async resume(): Promise<void> {
    if (this.destroyed) return;
    this.send({ type: 'resume' });
  }

  async setConfig(patch: Partial<CaptureConfig>): Promise<void> {
    this.config = { ...this.config, ...patch };
    this.send({ type: 'config', ...this.config });
  }

  async destroy(): Promise<void> {
    if (this.destroyed) return;
    this.destroyed = true;
    this.clearFirstFrameTimer();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const socket = this.socket;
    this.socket = null;
    this.failWaiters(new Error('capture destroyed'));
    if (socket && !socket.destroyed) {
      try {
        socket.write(`${JSON.stringify({ type: 'shutdown' })}\n`);
        socket.end();
      } catch {
        // ignore
      }
    }
    const pid = this.endpointPid ?? readSidecarEndpoint(this.instanceId)?.pid ?? null;
    await new Promise((r) => setTimeout(r, 300));
    if (pid) {
      try {
        process.kill(pid, 0);
        process.kill(pid);
      } catch {
        // 已退出
      }
      await new Promise((r) => setTimeout(r, 200));
      try {
        process.kill(pid, 0);
        process.kill(pid, 'SIGKILL');
      } catch {
        // 已退出
      }
    }
    removeSidecarEndpoint(this.instanceId);
    emitScreenLifecycle({ type: 'destroyed', instanceId: this.instanceId });
  }

  get lastFrameAgeMs(): number {
    return this.lastFrameAt === 0 ? Number.POSITIVE_INFINITY : Date.now() - this.lastFrameAt;
  }

  get lastAckAgeMs(): number {
    return this.lastAckAt === 0 ? Number.POSITIVE_INFINITY : Date.now() - this.lastAckAt;
  }
}

/** sidecar 空闲自退时限（与 Rust 侧一致；仅文档/测试引用）。 */
export const SIDECAR_IDLE_EXIT_MS = IDLE_EXIT_MS;
