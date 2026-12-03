import { AudioCodecError, type AudioCodec, type EncodedPacket, type PcmChunk } from './codec.js';

// G.711 μ-law 查表（编码 16bit→8bit，解码查 256 项还原表），2:1 压缩。
const BIAS = 0x84;
const CLIP = 32635;

// 标准 G.711 解码：sign/mantissa/exponent 重建。
const DECODE_TABLE = (() => {
  const table = new Int16Array(256);
  for (let i = 0; i < 256; i++) {
    const u = ~i & 0xff;
    const sign = u & 0x80;
    const exponent = (u >> 4) & 0x07;
    const mantissa = u & 0x0f;
    const magnitude = (((mantissa << 3) + BIAS) << exponent) - BIAS;
    table[i] = sign ? -magnitude : magnitude;
  }
  return table;
})();

function encodeSample(sample: number): number {
  const sign = sample < 0 ? 0x80 : 0;
  let magnitude = Math.min(Math.abs(sample), CLIP);
  magnitude += BIAS;
  let exponent = 7;
  for (let mask = 0x4000; (magnitude & mask) === 0 && exponent > 0; mask >>= 1) exponent--;
  const mantissa = (magnitude >> (exponent + 3)) & 0x0f;
  return ~(sign | (exponent << 4) | mantissa) & 0xff;
}

export class UlawCodec implements AudioCodec {
  readonly name = 'ulaw';
  constructor(
    readonly sampleRate: number = 48000,
    readonly channels: number = 1,
    readonly samplesPerPacket: number = 960,
  ) {}

  encode(chunk: PcmChunk): EncodedPacket[] {
    if (chunk.sampleRate !== this.sampleRate || chunk.channels !== this.channels) {
      throw new AudioCodecError(`ulaw mismatch: got ${chunk.sampleRate}Hz/${chunk.channels}ch`);
    }
    const out: EncodedPacket[] = [];
    const frameSamples = this.samplesPerPacket * this.channels;
    for (let off = 0; off < chunk.samples.length; off += frameSamples) {
      const count = Math.min(frameSamples, chunk.samples.length - off);
      // 每包独立缓冲：延迟投递的队列里存的是引用，复用会被后续编码覆写。
      const payload = new Uint8Array(count);
      for (let i = 0; i < count; i++) payload[i] = encodeSample(chunk.samples[off + i]);
      out.push({ payload, sampleCount: count / this.channels });
    }
    return out;
  }

  decode(packet: EncodedPacket): PcmChunk {
    if (packet.payload.length % this.channels !== 0) throw new AudioCodecError('ulaw payload not frame-aligned');
    const samples = new Int16Array((packet.payload.length / this.channels) * this.channels);
    for (let i = 0; i < packet.payload.length; i++) samples[i] = DECODE_TABLE[packet.payload[i]];
    return { sampleRate: this.sampleRate, channels: this.channels, format: 's16le', samples };
  }

  conceal(durationSamples: number): PcmChunk {
    return { sampleRate: this.sampleRate, channels: this.channels, format: 's16le', samples: new Int16Array(durationSamples * this.channels) };
  }
}
