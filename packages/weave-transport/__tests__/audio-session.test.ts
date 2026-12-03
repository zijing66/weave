import { describe, expect, it } from 'vitest';
import { AudioSession } from '../src/audio/audio-session.js';
import { PcmPassthroughCodec } from '../src/audio/pcm.js';
import { LoopbackTransport } from '../src/transport/loopback.js';
import type { PcmChunk } from '../src/audio/codec.js';

function chunk(samples: number, sampleRate = 48000, channels = 1): PcmChunk {
  const s = new Int16Array(samples * channels).fill(1234);
  return { sampleRate, channels, format: 's16le', samples: s };
}

function mkPair() {
  const tx = new LoopbackTransport();
  const rx = new LoopbackTransport();
  tx.wireTo(rx);
  rx.wireTo(tx);
  const sender = new AudioSession(tx, { codec: new PcmPassthroughCodec(48000, 1, 960) });
  const recv = new AudioSession(rx, { codec: new PcmPassthroughCodec(48000, 1, 960) });
  return { sender, recv };
}

/** 接收端先 start（先订阅），发端再 start（STREAM_HEADER 才有人接）。 */
async function startBoth(sender: AudioSession, recv: AudioSession): Promise<void> {
  await recv.start();
  await sender.start();
  await new Promise((r) => setTimeout(r, 20));
}

const tick = () => new Promise((r) => setTimeout(r, 20));

describe('AudioSession', () => {
  it('STREAM_HEADER 不符：headerMismatch 置位、不向 transport 回调抛异常', async () => {
    const tx = new LoopbackTransport();
    const rx = new LoopbackTransport();
    tx.wireTo(rx);
    const sender = new AudioSession(tx, { codec: new PcmPassthroughCodec(48000, 1, 960) });
    const recv = new AudioSession(rx, { codec: new PcmPassthroughCodec(44100, 1, 960) });
    await startBoth(sender, recv);
    expect(recv.getStats().headerMismatch).toBe(true);
    await sender.stop();
    await recv.stop();
  });

  it('decode 坏包不断流：decodeErrors 计数、后续帧照常解', async () => {
    const { sender, recv } = mkPair();
    const got: PcmChunk[] = [];
    recv.onChunk((c) => got.push(c));
    await startBoth(sender, recv);
    // 向接收侧 transport 直注一帧坏 payload（pcm 直通要求偶数字节；seq 顶格 nextExpected）
    const rxTransport = (recv as unknown as { session: { transport: LoopbackTransport } }).session.transport;
    rxTransport.emit({ streamId: 1, seq: 1, timestampMs: 0, payload: new Uint8Array([0x02, 1, 2, 3]) });
    await tick();
    sender.writePcm(chunk(960)); // seq1 与坏包撞号 → lateDropped
    sender.writePcm(chunk(960)); // seq2 照常解出
    await tick();
    expect(recv.getStats().decodeErrors).toBeGreaterThanOrEqual(1);
    expect(got.length).toBe(1); // 坏包后的正常帧照常解出
    await sender.stop();
    await recv.stop();
  });

  it('writePcm 尾部不足一包缓冲到下一拍', async () => {
    const { sender, recv } = mkPair();
    const got: PcmChunk[] = [];
    recv.onChunk((c) => got.push(c));
    await startBoth(sender, recv);
    sender.writePcm(chunk(500));
    await tick();
    expect(got.length).toBe(0);
    sender.writePcm(chunk(460));
    await tick();
    expect(got.length).toBe(1);
    expect(got[0]!.samples.length).toBe(960);
    await sender.stop();
    await recv.stop();
  });

  it('端到端数值还原（直通 codec，逐样本相等）', async () => {
    const { sender, recv } = mkPair();
    const got: PcmChunk[] = [];
    recv.onChunk((c) => got.push(c));
    await startBoth(sender, recv);
    const source = chunk(2880);
    sender.writePcm(source);
    await tick();
    expect(got.length).toBe(3);
    const flat = new Int16Array(got.reduce((n, c) => n + c.samples.length, 0));
    let off = 0;
    for (const c of got) {
      flat.set(c.samples, off);
      off += c.samples.length;
    }
    expect(Array.from(flat)).toEqual(Array.from(source.samples));
    expect(recv.getStats().headerMismatch).toBe(false);
    await sender.stop();
    await recv.stop();
  });
});
