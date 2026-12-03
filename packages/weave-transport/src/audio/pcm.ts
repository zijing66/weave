import { AudioCodecError, type AudioCodec, type EncodedPacket, type PcmChunk } from './codec.js';

/** s16le 直通：零损耗基线。 */
export class PcmPassthroughCodec implements AudioCodec {
  readonly name = 'pcm-s16le';
  constructor(
    readonly sampleRate: number = 48000,
    readonly channels: number = 1,
    readonly samplesPerPacket: number = 960,
  ) {}

  encode(chunk: PcmChunk): EncodedPacket[] {
    this.assertMatches(chunk);
    const out: EncodedPacket[] = [];
    const stride = this.samplesPerPacket * this.channels;
    for (let off = 0; off < chunk.samples.length; off += stride) {
      const slice = chunk.samples.slice(off, off + stride);
      out.push({ payload: new Uint8Array(slice.buffer, slice.byteOffset, slice.byteLength), sampleCount: slice.length / this.channels });
    }
    return out;
  }

  decode(packet: EncodedPacket): PcmChunk {
    const bytes = packet.payload;
    if (bytes.length % 2 !== 0) throw new AudioCodecError('odd payload length');
    const samples = new Int16Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
    return { sampleRate: this.sampleRate, channels: this.channels, format: 's16le', samples };
  }

  conceal(durationSamples: number): PcmChunk {
    return { sampleRate: this.sampleRate, channels: this.channels, format: 's16le', samples: new Int16Array(durationSamples * this.channels) };
  }

  private assertMatches(chunk: PcmChunk): void {
    if (chunk.sampleRate !== this.sampleRate || chunk.channels !== this.channels) {
      throw new AudioCodecError(`pcm mismatch: got ${chunk.sampleRate}Hz/${chunk.channels}ch`);
    }
  }
}
