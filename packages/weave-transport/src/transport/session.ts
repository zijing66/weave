import { FrameReceiver } from './receiver.js';
import type { FrameTransport } from './transport.js';
import type { MediaFrame, ReceiverConfig, StreamGap } from '../types.js';

/**
 * 会话生命周期 + 帧收发编排：seq/timestampMs 由这里分配（调用方只给 payload
 * 与逻辑时刻），序号语义不随传输实现漂移。
 */
export class TransportSession {
  readonly receiver: FrameReceiver;
  private nextSeq = 0;
  private unsubscribe: (() => void) | null = null;
  private ticker: ReturnType<typeof setInterval> | null = null;

  constructor(
    readonly transport: FrameTransport,
    receiverConfig?: ReceiverConfig,
  ) {
    this.receiver = new FrameReceiver(receiverConfig);
  }

  async start(): Promise<void> {
    await this.transport.open();
    this.unsubscribe = this.transport.onFrame((frame) => this.receiver.push(frame));
    this.ticker = setInterval(() => this.receiver.tick(), 10);
  }

  async stop(): Promise<void> {
    this.receiver.flush();
    if (this.ticker) clearInterval(this.ticker);
    this.ticker = null;
    this.unsubscribe?.();
    this.unsubscribe = null;
    await this.transport.close();
  }

  sendFrame(payload: Uint8Array, opts: { streamId?: number; timestampMs?: number; last?: boolean } = {}): MediaFrame {
    const frame: MediaFrame = {
      streamId: opts.streamId ?? 1,
      seq: this.nextSeq,
      timestampMs: opts.timestampMs ?? Date.now() >>> 0,
      payload,
      last: opts.last,
    };
    this.nextSeq = (this.nextSeq + 1) >>> 0;
    this.transport.send(frame);
    return frame;
  }

  onGap(handler: (gap: StreamGap) => void): () => void {
    this.receiver.onGap(handler);
    return () => this.receiver.onGap(() => {});
  }
}
