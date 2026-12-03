import type { MediaFrame } from '../types.js';
import type { FrameTransport } from './transport.js';

/**
 * RTP 适配器骨架（L1 插槽可扩展性证明）：包头布局照 RFC 3550 定义、
 * 方法全部空实现 + 单测桩。第二个真实协议接入时从这里长出来。
 *
 * RTP 固定头（12 字节，大端）：V(2) P(1) X(1) CC(4) / M(1) PT(7) /
 * sequence number(u16) / timestamp(u32) / SSRC(u32)。
 * 映射：seq → sequence number（u16 回绕）、timestampMs → timestamp（u32，
 * RTP 时钟单位 1/1000s）、streamId+本地 → SSRC（v1 骨架不实现 SSRC 协商）。
 */
export const RTP_HEADER_LEN = 12;

export function buildRtpHeaderPlaceholder(seq: number, timestampMs: number): Uint8Array {
  const out = new Uint8Array(RTP_HEADER_LEN);
  out[0] = 0x80; // V=2, P=0, X=0, CC=0
  out[1] = 97;   // M=0, PT=97 (dynamic)
  const dv = new DataView(out.buffer);
  dv.setUint16(2, seq & 0xffff, false);
  dv.setUint32(4, timestampMs >>> 0, false);
  dv.setUint32(8, 0x5745_4156, false); // SSRC 占位 'WEAV'
  return out;
}

export class RtpTransport implements FrameTransport {
  readonly name = 'rtp';
  readonly direction = 'duplex' as const;
  readonly maxPayloadBytes = 1200;
  private handlers = new Set<(frame: MediaFrame) => void>();

  constructor(
    readonly remoteHost: string,
    readonly remotePort: number,
  ) {}

  async open(): Promise<void> {
    // 骨架：待接 UDP socket。
  }

  async close(): Promise<void> {
    // 骨架：待关 socket。
  }

  send(_frame: MediaFrame): void {
    // 骨架：待装 RTP 头（buildRtpHeaderPlaceholder）+ UDP 发送。
  }

  onFrame(handler: (frame: MediaFrame) => void): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }
}
