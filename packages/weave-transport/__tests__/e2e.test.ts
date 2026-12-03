import { describe, expect, it } from 'vitest';
import { AudioSession } from '../src/audio/audio-session.js';
import { UlawCodec } from '../src/audio/ulaw.js';
import { DuplexStreamTransport } from '../src/transport/stream.js';
import { LoopbackTransport } from '../src/transport/loopback.js';
import { Duplex } from 'node:stream';
import type { PcmChunk } from '../src/audio/codec.js';

/** socket 语义的内存 Duplex 对：write 进对方 readable，不回声。 */
function socketPair(): [Duplex, Duplex] {
  const s1 = new Duplex({ read() {}, write(chunk, _enc, cb) { s2.push(chunk); cb(); } });
  const s2 = new Duplex({ read() {}, write(chunk, _enc, cb) { s1.push(chunk); cb(); } });
  return [s1, s2];
}

const drain = () => new Promise((r) => setTimeout(r, 50));

function sinePcm(totalSamples: number, sampleRate = 48000): PcmChunk {
  const s = new Int16Array(totalSamples);
  for (let i = 0; i < totalSamples; i++) {
    s[i] = Math.round(Math.sin((i / sampleRate) * 2 * Math.PI * 440) * 8000);
  }
  return { sampleRate, channels: 1, format: 's16le', samples: s };
}

describe('端到端验收基线', () => {
  it('DuplexStreamTransport：wa-frame 真实字节流双向', async () => {
    const [a, b] = socketPair();
    const txSession = new AudioSession(new DuplexStreamTransport(a), { codec: new UlawCodec(48000, 1, 960) });
    const rxSession = new AudioSession(new DuplexStreamTransport(b), { codec: new UlawCodec(48000, 1, 960) });
    const got: PcmChunk[] = [];
    rxSession.onChunk((c) => got.push(c));
    await txSession.start();
    await rxSession.start();

    const source = sinePcm(9600); // 10 包
    txSession.writePcm(source);
    await drain();

    expect(got.length).toBe(10);
    const restored = new Int16Array(got.reduce((n, c) => n + c.samples.length, 0));
    let off = 0;
    for (const c of got) {
      restored.set(c.samples, off);
      off += c.samples.length;
    }
    let maxErr = 0;
    for (let i = 0; i < source.samples.length; i++) {
      maxErr = Math.max(maxErr, Math.abs(restored[i]! - source.samples[i]!));
    }
    expect(maxErr).toBeLessThanOrEqual(132); // μ-law 量化噪声
    expect(rxSession.getStats().decodeErrors).toBe(0);
    await txSession.stop();
    await rxSession.stop();
  });

  it('故障注入：drop + 乱序下解码不崩、缺口走 gap 通道', async () => {
    const tx = new LoopbackTransport({ dropRate: 0.1, reorderWindow: 3 });
    const rx = new LoopbackTransport();
    tx.wireTo(rx);
    const txSession = new AudioSession(tx, {
      codec: new UlawCodec(48000, 1, 960),
      receiver: { reorderTimeoutMs: 10 },
    });
    const rxSession = new AudioSession(rx, {
      codec: new UlawCodec(48000, 1, 960),
      receiver: { reorderTimeoutMs: 10 },
    });
    const gaps: { fromSeq: number; count: number }[] = [];
    rxSession.onGapSource((g) => gaps.push({ fromSeq: g.fromSeq, count: g.count }));
    const got: PcmChunk[] = [];
    rxSession.onChunk((c) => got.push(c));
    await txSession.start();
    await rxSession.start();
    txSession.writePcm(sinePcm(96000)); // 100 包，注入 10% 丢包
    await drain();
    await drain();
    // drop 10% + 乱序 lateDropped 叠加，到达数有统计波动；意图 = 不崩、gap 通道通
    expect(got.length).toBeGreaterThan(50);
    expect(rxSession.getStats().decodeErrors).toBe(0);
    expect(gaps.length).toBeGreaterThan(0); // 丢包走了显式 gap 事件（conceal 通道可用）
    await txSession.stop();
    await rxSession.stop();
  });
});
