import { DEFAULT_RECEIVER_CONFIG, seqDiff, type MediaFrame, type ReceiverConfig, type ReceiverStats, type StreamGap } from '../types.js';

/**
 * 接收管线可靠性策略：按 seq 重排 + 丢包检测。策略对 payload 内容无感，
 * gap 事件交给上层决定怎么补（音频 = conceal，文件型 = 重传请求）。
 * 流起点锚定 = 收到的第一帧（v1 会话恒以 seq0 的 STREAM_HEADER 开场，
 * 接收端先于发送端启动即拿到 seq 基准；不支持中途入流）。
 */
export class FrameReceiver {
  private cfg: Required<ReceiverConfig>;
  private started = false;
  private nextExpected = 0;
  private buffered = new Map<number, MediaFrame>();
  private gapHandler: ((gap: StreamGap) => void) | null = null;
  private frameHandler: ((frame: MediaFrame) => void) | null = null;
  private stats: ReceiverStats = { received: 0, delivered: 0, lost: 0, reordered: 0, lateDropped: 0 };
  private now: () => number;
  private waitFor: { since: number } | null = null;
  private lastDeliveredTs = 0;

  constructor(config: ReceiverConfig = {}, now: () => number = Date.now) {
    this.cfg = { ...DEFAULT_RECEIVER_CONFIG, ...config };
    this.now = now;
  }

  onFrame(handler: (frame: MediaFrame) => void): void {
    this.frameHandler = handler;
  }

  onGap(handler: (gap: StreamGap) => void): void {
    this.gapHandler = handler;
  }

  getStats(): ReceiverStats {
    return { ...this.stats };
  }

  push(frame: MediaFrame): void {
    this.stats.received++;
    if (!this.started) {
      this.started = true;
      this.nextExpected = frame.seq;
      this.lastDeliveredTs = frame.timestampMs;
      this.deliver(frame);
      this.nextExpected = (frame.seq + 1) >>> 0;
      return;
    }
    const diff = seqDiff(frame.seq, this.nextExpected);
    if (diff < 0) {
      this.stats.lateDropped++;
      return;
    }
    if (diff === 0) {
      this.deliver(frame);
      this.nextExpected = (frame.seq + 1) >>> 0;
      this.advance();
      return;
    }
    if (this.buffered.has(frame.seq)) return;
    this.stats.reordered++;
    this.buffered.set(frame.seq, frame);
    if (this.waitFor === null) {
      this.waitFor = { since: this.now() };
    }
    if (this.buffered.size >= this.cfg.maxReorderDepth) {
      this.flushOldest();
    }
  }

  /** 超时窗口推进：由宿主按拍调用（会话层挂 timer / 消费循环）。 */
  tick(): void {
    if (this.buffered.size === 0 || this.waitFor === null) return;
    if (this.now() - this.waitFor.since < this.cfg.reorderTimeoutMs) return;
    this.flushOldest();
  }

  /** 会话收尾：按序放行缓冲中剩余帧（缺口不再等，直接报 gap 冲过去）。 */
  flush(): void {
    this.waitFor = null;
    while (this.buffered.size > 0) {
      this.flushOldest();
    }
  }

  private oldestBufferedSeq(): number {
    let min = -1;
    for (const seq of this.buffered.keys()) {
      if (min < 0 || seqDiff(seq, min) < 0) min = seq;
    }
    return min;
  }

  /** 从 nextExpected 起放行缓冲中连续的帧；缓冲头仍有缺口则报 gap 后跳到最老帧。 */
  private advance(): void {
    this.waitFor = null;
    while (this.buffered.has(this.nextExpected)) {
      const frame = this.buffered.get(this.nextExpected)!;
      this.buffered.delete(this.nextExpected);
      this.deliver(frame);
      this.nextExpected = (this.nextExpected + 1) >>> 0;
    }
    if (this.buffered.size > 0) {
      this.waitFor = { since: this.now() };
    }
  }

  private flushOldest(): void {
    const oldest = this.oldestBufferedSeq();
    const gapCount = seqDiff(oldest, this.nextExpected);
    if (gapCount > 0) {
      this.emitGap(this.nextExpected, gapCount, this.buffered.get(oldest)!);
    }
    const frame = this.buffered.get(oldest)!;
    this.buffered.delete(oldest);
    this.deliver(frame);
    this.nextExpected = (oldest + 1) >>> 0;
    this.advance();
  }

  private emitGap(fromSeq: number, count: number, next: MediaFrame): void {
    this.stats.lost += count;
    this.gapHandler?.({
      streamId: next.streamId,
      fromSeq,
      count,
      durationMs: Math.max(0, seqDiff(next.timestampMs, this.lastDeliveredTs)),
    });
  }

  private deliver(frame: MediaFrame): void {
    this.stats.delivered++;
    this.lastDeliveredTs = frame.timestampMs;
    this.frameHandler?.(frame);
  }
}
