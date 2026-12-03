/**
 * codec 接口（L2）：纯函数、无内部可变状态；损坏 payload 抛 AudioCodecError，
 * 由接收管线捕获计数，不打断循环。
 */
export interface PcmChunk {
  sampleRate: number;
  channels: number;
  format: 's16le';
  samples: Int16Array;
}

export interface EncodedPacket {
  payload: Uint8Array;
  /** 该包覆盖的每声道样本数。 */
  sampleCount: number;
}

export class AudioCodecError extends Error {}

export interface AudioCodec {
  readonly name: string;
  readonly sampleRate: number;
  readonly channels: number;
  /** 每声道样本数/包，发送侧按此定长切片。 */
  readonly samplesPerPacket: number;
  encode(chunk: PcmChunk): EncodedPacket[];
  decode(packet: EncodedPacket): PcmChunk;
  /** 丢包隐藏：按缺口时长生成占位块。v1 = 静音；接口位留给将来 PLC。 */
  conceal(durationSamples: number): PcmChunk;
}
