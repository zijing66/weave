import type { Duplex } from 'node:stream';
import { WaFrameStream, encodeFrame } from './waframe.js';
import type { MediaFrame } from '../types.js';
import type { FrameTransport } from './transport.js';

/**
 * 桥接 Node Duplex（socket/管道）：发送侧 wa-frame 打包写流，接收侧喂字节
 * 解帧回调——真实字节流上的自研帧协议端到端。
 */
export class DuplexStreamTransport implements FrameTransport {
  readonly name = 'waframe-stream';
  readonly direction = 'duplex' as const;
  private handlers = new Set<(frame: MediaFrame) => void>();
  private stream = new WaFrameStream();
  private onData: (chunk: Buffer) => void = () => {};

  constructor(private readonly duplex: Duplex) {}

  async open(): Promise<void> {
    this.onData = (chunk) => {
      const { frames } = this.stream.pushBytes(new Uint8Array(chunk));
      for (const f of frames) {
        for (const h of this.handlers) h(f);
      }
    };
    this.duplex.on('data', this.onData);
  }

  async close(): Promise<void> {
    this.duplex.off('data', this.onData);
  }

  send(frame: MediaFrame): void {
    try {
      this.duplex.write(Buffer.from(encodeFrame(frame)));
    } catch {
      // 不可靠语义：写流失败不向调用方抛（对端关闭等）。
    }
  }

  onFrame(handler: (frame: MediaFrame) => void): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }
}
