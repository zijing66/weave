import type { MediaFrame, TransportDirection } from '../types.js';
import type { FrameTransport } from './transport.js';

export interface LoopbackFaults {
  /** 0–1，按帧随机丢弃。 */
  dropRate?: number;
  /** 乱序窗口：帧延迟 1–N 拍后再投递（>1 时可能与后帧换序）。 */
  reorderWindow?: number;
  /** 固定延迟毫秒。 */
  latencyMs?: number;
}

/**
 * 内存直连传输（单测与 demo 底座）：wireTo 把本端发送桥接到对端接收
 * （双向互连不成环——桥接只进对端的帧监听器，不再触发对端的桥）。
 * 故障注入参数只影响投递节奏与到达率，不改帧内容。
 */
export class LoopbackTransport implements FrameTransport {
  readonly name = 'waframe-loopback';
  private handlers = new Set<(frame: MediaFrame) => void>();
  private bridges = new Set<LoopbackTransport>();
  private queue: { frame: MediaFrame; at: number }[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  private sentCount = 0;

  constructor(
    private faults: LoopbackFaults = {},
    readonly direction: TransportDirection = 'duplex',
  ) {}

  async open(): Promise<void> {
    // 零延迟帧同步直达（send 里 delay===0 即 deliver），timer 只为延迟帧存在：
    // 队列空不空转（1ms 一拍 = 1000Hz 纯唤醒），push 第一枚延迟帧才起。
    if (!this.timer && this.queue.length > 0) this.timer = setInterval(() => this.pump(), 1);
  }

  async close(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.queue = [];
  }

  /** 测试钩子：直注延迟帧后没有 send 路径可起 timer，补一拍起泵。 */
  armTimer(): void {
    if (!this.timer && this.queue.length > 0) this.timer = setInterval(() => this.pump(), 1);
  }

  send(frame: MediaFrame): void {
    this.sentCount++;
    if (this.faults.dropRate && Math.random() < this.faults.dropRate) return;
    const delay =
      (this.faults.latencyMs ?? 0) +
      (this.faults.reorderWindow ? Math.floor(Math.random() * this.faults.reorderWindow) : 0);
    if (delay === 0) {
      this.deliver(frame);
      return;
    }
    this.queue.push({ frame, at: Date.now() + delay });
    if (!this.timer) this.timer = setInterval(() => this.pump(), 1);
  }

  private pump(): void {
    const now = Date.now();
    const due = this.queue.filter((q) => q.at <= now);
    this.queue = this.queue.filter((q) => q.at > now);
    if (this.queue.length === 0 && this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    for (const q of due) this.deliver(q.frame);
  }

  /** socket 语义：send 只到对端（桥），本端 handler 只收来自对端的帧。 */
  private deliver(frame: MediaFrame): void {
    for (const b of this.bridges) b.ingest(frame);
  }

  /** 桥接入口：只进本端帧监听器（不触发本端桥，互连不成环）。 */
  ingest(frame: MediaFrame): void {
    for (const h of this.handlers) h(frame);
  }

  onFrame(handler: (frame: MediaFrame) => void): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  /** 测试钩子：本端发送 → 对端接收。 */
  wireTo(other: LoopbackTransport): void {
    this.bridges.add(other);
  }

  /** 供单测直注一帧（绕过 send 的故障注入）。 */
  emit(frame: MediaFrame): void {
    this.ingest(frame);
  }

  get framesSent(): number {
    return this.sentCount;
  }
}
