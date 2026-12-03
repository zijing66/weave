import type { MediaFrame } from '../types.js';

/**
 * wa-frame 线上帧格式（自研帧协议本体）：16 字节头 + payload，小端。
 * 0:2 magic 'WA' / 2 version / 3 flags(bit0=last) / 4:2 streamId /
 * 6:4 seq / 10:4 timestampMs / 14:2 payloadLen。
 */
const MAGIC_0 = 0x57;
const MAGIC_1 = 0x41;
const VERSION = 1;
const HEADER_LEN = 16;
const FLAG_LAST = 0x01;
export const MAX_FRAME_PAYLOAD = 0xffff;

export class WaFrameError extends Error {}

export function encodeFrame(frame: MediaFrame): Uint8Array {
  const len = frame.payload.length;
  if (len > MAX_FRAME_PAYLOAD) throw new WaFrameError(`payload ${len} > ${MAX_FRAME_PAYLOAD}`);
  const out = new Uint8Array(HEADER_LEN + len);
  const dv = new DataView(out.buffer);
  out[0] = MAGIC_0;
  out[1] = MAGIC_1;
  out[2] = VERSION;
  out[3] = frame.last ? FLAG_LAST : 0;
  dv.setUint16(4, frame.streamId, true);
  dv.setUint32(6, frame.seq >>> 0, true);
  dv.setUint32(10, frame.timestampMs >>> 0, true);
  dv.setUint16(14, len, true);
  out.set(frame.payload, HEADER_LEN);
  return out;
}

export interface WaFrameDecodeResult {
  frames: MediaFrame[];
  /** 拒识坏段时报告坏字节偏移（从 pushBytes 累计），无坏段 = null。 */
  badOffset: number | null;
}

/**
 * 流式解包：处理任意切分边界（半帧缓存、粘帧批量吐出）。
 * 校验失败丢弃坏段并报告偏移，不 resync（假定 TCP 型字节流）。
 */
export class WaFrameStream {
  private buf: Uint8Array = new Uint8Array(0);
  private consumed = 0;

  pushBytes(bytes: Uint8Array): WaFrameDecodeResult {
    const merged = new Uint8Array(this.buf.length + bytes.length);
    merged.set(this.buf);
    merged.set(bytes, this.buf.length);
    this.buf = merged;
    const frames: MediaFrame[] = [];
    let badOffset: number | null = null;
    let pos = 0;
    while (pos + HEADER_LEN <= this.buf.length) {
      const dv = new DataView(this.buf.buffer, this.buf.byteOffset + pos, HEADER_LEN);
      if (this.buf[pos] !== MAGIC_0 || this.buf[pos + 1] !== MAGIC_1 || this.buf[pos + 2] !== VERSION) {
        badOffset = this.consumed + pos;
        pos = this.buf.length;
        break;
      }
      const payloadLen = dv.getUint16(14, true);
      if (pos + HEADER_LEN + payloadLen > this.buf.length) break;
      frames.push({
        streamId: dv.getUint16(4, true),
        seq: dv.getUint32(6, true),
        timestampMs: dv.getUint32(10, true),
        last: (this.buf[pos + 3] & FLAG_LAST) !== 0,
        payload: this.buf.slice(pos + HEADER_LEN, pos + HEADER_LEN + payloadLen),
      });
      pos += HEADER_LEN + payloadLen;
    }
    this.buf = this.buf.slice(pos);
    this.consumed += pos;
    if (badOffset !== null) this.buf = new Uint8Array(0);
    return { frames, badOffset };
  }
}
