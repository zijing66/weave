import { describe, expect, it } from 'vitest';
import { RTP_HEADER_LEN, RtpTransport, buildRtpHeaderPlaceholder } from '../src/transport/rtp.js';

describe('RtpTransport 骨架桩', () => {
  it('构造不抛、名字与上限声明', async () => {
    const t = new RtpTransport('127.0.0.1', 5004);
    expect(t.name).toBe('rtp');
    expect(t.maxPayloadBytes).toBeGreaterThan(0);
    await t.open();
    await t.close();
  });

  it('接口形状契约：send/onFrame 为 noop 且退订函数可调用', async () => {
    const t = new RtpTransport('127.0.0.1', 5004);
    await t.open();
    const got: unknown[] = [];
    const off = t.onFrame((f) => got.push(f));
    expect(() => t.send({ streamId: 1, seq: 0, timestampMs: 0, payload: new Uint8Array(4) })).not.toThrow();
    off();
    off(); // 幂等
    await t.close();
    expect(got.length).toBe(0);
  });

  it('RTP 头占位布局（V=2, PT=97, 大端 seq/ts/SSRC）', () => {
    const h = buildRtpHeaderPlaceholder(0x1234, 0x5678_9abc);
    expect(h.length).toBe(RTP_HEADER_LEN);
    expect(h[0]).toBe(0x80);
    expect(h[1]).toBe(97);
    expect((h[2]! << 8) | h[3]!).toBe(0x1234);
  });
});
