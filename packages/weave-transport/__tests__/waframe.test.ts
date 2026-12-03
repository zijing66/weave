import { describe, expect, it } from 'vitest';
import { WaFrameError, WaFrameStream, encodeFrame } from '../src/transport/waframe.js';
import type { MediaFrame } from '../src/types.js';

function frame(seq: number, payloadLen = 4, last = false): MediaFrame {
  return {
    streamId: 1,
    seq,
    timestampMs: 1000 + seq,
    last,
    payload: new Uint8Array(payloadLen).fill(seq & 0xff),
  };
}

describe('wa-frame 帧边界', () => {
  it('单帧打包/解析 roundtrip', () => {
    const f = frame(7, 10, true);
    const bytes = encodeFrame(f);
    expect(bytes.length).toBe(16 + 10);
    const { frames, badOffset } = new WaFrameStream().pushBytes(bytes);
    expect(badOffset).toBeNull();
    expect(frames.length).toBe(1);
    expect(frames[0]).toMatchObject({ streamId: 1, seq: 7, timestampMs: 1007, last: true });
    expect(Array.from(frames[0]!.payload)).toEqual(Array.from(f.payload));
  });

  it('逐字节喂入：半帧缓存后拼出完整帧', () => {
    const bytes = encodeFrame(frame(1, 8));
    const stream = new WaFrameStream();
    for (let i = 0; i < bytes.length - 1; i++) {
      const r = stream.pushBytes(bytes.subarray(i, i + 1));
      expect(r.frames.length).toBe(0);
    }
    const final = stream.pushBytes(bytes.subarray(bytes.length - 1));
    expect(final.frames.length).toBe(1);
    expect(final.frames[0]!.seq).toBe(1);
  });

  it('粘包批量：一次喂两帧吐两帧', () => {
    const bytes = new Uint8Array([...encodeFrame(frame(1, 4)), ...encodeFrame(frame(2, 6))]);
    const { frames } = new WaFrameStream().pushBytes(bytes);
    expect(frames.map((f) => f.seq)).toEqual([1, 2]);
  });

  it('坏 magic：拒识并报告偏移', () => {
    const bytes = encodeFrame(frame(1, 4));
    bytes[0] = 0x00;
    const { frames, badOffset } = new WaFrameStream().pushBytes(bytes);
    expect(frames.length).toBe(0);
    expect(badOffset).toBe(0);
  });

  it('坏 version 拒识', () => {
    const bytes = encodeFrame(frame(1, 4));
    bytes[2] = 9;
    const { badOffset } = new WaFrameStream().pushBytes(bytes);
    expect(badOffset).toBe(0);
  });

  it('payload 超 u16 上限 encode 抛 WaFrameError', () => {
    expect(() => encodeFrame(frame(1, 0x10000))).toThrow(WaFrameError);
  });

  it('flags 保留位 roundtrip 后 last 语义正确', () => {
    const notLast = new WaFrameStream().pushBytes(encodeFrame(frame(1, 2, false)));
    const last = new WaFrameStream().pushBytes(encodeFrame(frame(1, 2, true)));
    expect(notLast.frames[0]!.last).toBe(false);
    expect(last.frames[0]!.last).toBe(true);
  });
});
