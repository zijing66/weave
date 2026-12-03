import { describe, expect, it } from 'vitest';
import { PcmPassthroughCodec } from '../src/audio/pcm.js';
import { UlawCodec } from '../src/audio/ulaw.js';
import { AudioCodecError } from '../src/audio/codec.js';
import type { PcmChunk } from '../src/audio/codec.js';

function sinePcm(samples: number, sampleRate = 48000, channels = 1): PcmChunk {
  const s = new Int16Array(samples * channels);
  for (let i = 0; i < samples; i++) {
    const v = Math.round(Math.sin((i / sampleRate) * 2 * Math.PI * 440) * 8000);
    for (let ch = 0; ch < channels; ch++) s[i * channels + ch] = v;
  }
  return { sampleRate, channels, format: 's16le', samples: s };
}

describe('PcmPassthroughCodec', () => {
  it('roundtrip 逐样本相等（整包）', () => {
    const codec = new PcmPassthroughCodec(48000, 1, 960);
    const chunk = sinePcm(960);
    const [packet] = codec.encode(chunk);
    const out = codec.decode(packet);
    expect(out.samples).toEqual(chunk.samples);
  });

  it('非整包尾部样本：encode 分片、decode 还原', () => {
    const codec = new PcmPassthroughCodec(48000, 1, 960);
    const chunk = sinePcm(2000); // 2 整包 + 80 尾
    const packets = codec.encode(chunk);
    expect(packets.length).toBe(3);
    expect(packets[2]!.sampleCount).toBe(80);
    const all = packets.flatMap((p) => Array.from(codec.decode(p).samples));
    expect(all).toEqual(Array.from(chunk.samples));
  });

  it('sampleRate 不匹配抛 AudioCodecError', () => {
    const codec = new PcmPassthroughCodec(48000, 1, 960);
    expect(() => codec.encode(sinePcm(960, 44100))).toThrow(AudioCodecError);
  });

  it('conceal 生成静音', () => {
    const codec = new PcmPassthroughCodec(48000, 1, 960);
    const silence = codec.conceal(480);
    expect(silence.samples.length).toBe(480);
    expect(silence.samples.every((v) => v === 0)).toBe(true);
  });
});

describe('UlawCodec', () => {
  it('roundtrip 误差在量化噪声内（≤ 0.4% FS ≈ 132/32768）', () => {
    const codec = new UlawCodec(48000, 1, 960);
    const chunk = sinePcm(960);
    const [packet] = codec.encode(chunk);
    expect(packet!.payload.length).toBe(960); // 2:1
    const out = codec.decode(packet!);
    let maxErr = 0;
    for (let i = 0; i < chunk.samples.length; i++) {
      maxErr = Math.max(maxErr, Math.abs(out.samples[i]! - chunk.samples[i]!));
    }
    expect(maxErr).toBeLessThanOrEqual(132);
  });

  it('静音（0）roundtrip 精确', () => {
    const codec = new UlawCodec(48000, 1, 960);
    const chunk: PcmChunk = { sampleRate: 48000, channels: 1, format: 's16le', samples: new Int16Array(960) };
    const out = codec.decode(codec.encode(chunk)[0]!);
    expect(out.samples).toEqual(chunk.samples);
  });

  it('多声道交错保持', () => {
    const codec = new UlawCodec(48000, 2, 480);
    const chunk = sinePcm(480, 48000, 2);
    const out = codec.decode(codec.encode(chunk)[0]!);
    let maxErr = 0;
    for (let i = 0; i < chunk.samples.length; i++) {
      maxErr = Math.max(maxErr, Math.abs(out.samples[i]! - chunk.samples[i]!));
    }
    expect(maxErr).toBeLessThanOrEqual(132);
  });
});
