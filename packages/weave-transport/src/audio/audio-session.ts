import { TransportSession } from '../transport/session.js';
import type { FrameTransport } from '../transport/transport.js';
import type { ReceiverConfig, StreamGap } from '../types.js';
import type { PcmChunk } from './codec.js';
import type { AudioCodec } from './codec.js';
import { AudioCodecError } from './codec.js';

const PAYLOAD_TYPE_STREAM_HEADER = 0x01;
const PAYLOAD_TYPE_AUDIO_DATA = 0x02;

function withTypeByte(type: number, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(payload.length + 1);
  out[0] = type;
  out.set(payload, 1);
  return out;
}

/**
 * L2 音频会话：L3（采集源/消费端）的门面——两端只看 PcmChunk 进出，
 * 编码/分片/序号/重排/丢包 conceal 全在门面后面。
 * STREAM_HEADER 帧用于接收侧自检（两端 codec 配置须一致，v1 无握手续约）。
 */

export interface AudioSessionStats {
  decoded: number;
  decodeErrors: number;
  concealedMs: number;
}

export interface AudioSessionConfig {
  codec: AudioCodec;
  receiver?: ReceiverConfig;
}

export interface AudioSessionStats {
  decoded: number;
  decodeErrors: number;
  concealedMs: number;
  /** STREAM_HEADER 与本地 codec 配置不符（对端配错），此后帧不再解。 */
  headerMismatch: boolean;
}

interface StreamHeaderPayload {
  codec: string;
  sampleRate: number;
  channels: number;
  samplesPerPacket: number;
}

export class AudioSession {
  private session: TransportSession;
  private pending: Int16Array | null = null;
  private pendingLen = 0;
  private chunkHandler: ((chunk: PcmChunk) => void) | null = null;
  private stats: AudioSessionStats = { decoded: 0, decodeErrors: 0, concealedMs: 0, headerMismatch: false };
  private headerChecked = false;

  constructor(
    transport: FrameTransport,
    private readonly config: AudioSessionConfig,
  ) {
    this.session = new TransportSession(transport, config.receiver);
  }

  async start(): Promise<void> {
    this.session.receiver.onFrame((frame) => this.onFrame(frame));
    await this.session.start();
    this.session.sendFrame(this.encodeStreamHeader());
  }

  async stop(): Promise<void> {
    await this.session.stop();
  }

  /** 发送入口（L3 采集侧只看这里）：凑满 samplesPerPacket 才编码发送，尾部缓冲。 */
  writePcm(chunk: PcmChunk): void {
    const stride = this.config.codec.samplesPerPacket * this.config.codec.channels;
    let samples = chunk.samples;
    if (this.pendingLen > 0) {
      const merged = new Int16Array(this.pendingLen + samples.length);
      merged.set(this.pending!.subarray(0, this.pendingLen));
      merged.set(samples, this.pendingLen);
      samples = merged;
    }
    let off = 0;
    for (; off + stride <= samples.length; off += stride) {
      this.emitPackets(samples.subarray(off, off + stride));
    }
    this.pendingLen = samples.length - off;
    this.pending = new Int16Array(stride);
    this.pending.set(samples.subarray(off), 0);
  }

  /** 接收出口：解码后的 PCM 按拍回调（gap 已经 conceal 填充）。 */
  onChunk(handler: (chunk: PcmChunk) => void): void {
    this.chunkHandler = handler;
  }

  /** gap 事件源（消费端可自定 conceal 策略，如文件型重传）。 */
  onGapSource(handler: (gap: StreamGap) => void): () => void {
    return this.session.onGap(handler);
  }

  getStats(): AudioSessionStats {
    return { ...this.stats };
  }

  private emitPackets(samples: Int16Array): void {
    const packets = this.config.codec.encode({
      sampleRate: this.config.codec.sampleRate,
      channels: this.config.codec.channels,
      format: 's16le',
      samples,
    });
    const now = (Date.now() >>> 0);
    for (const p of packets) {
      this.session.sendFrame(withTypeByte(PAYLOAD_TYPE_AUDIO_DATA, p.payload), { timestampMs: now });
    }
  }

  private encodeStreamHeader(): Uint8Array {
    const c = this.config.codec;
    const header: StreamHeaderPayload = { codec: c.name, sampleRate: c.sampleRate, channels: c.channels, samplesPerPacket: c.samplesPerPacket };
    return withTypeByte(PAYLOAD_TYPE_STREAM_HEADER, new TextEncoder().encode(JSON.stringify(header)));
  }

  private onFrame(frame: { payload: Uint8Array; timestampMs: number }): void {
    const type = frame.payload[0];
    const body = frame.payload.subarray(1);
    if (type === PAYLOAD_TYPE_STREAM_HEADER) {
      this.checkHeader(body);
      return;
    }
    if (type !== PAYLOAD_TYPE_AUDIO_DATA) return;
    if (this.stats.headerMismatch) return;
    if (!this.headerChecked) this.headerChecked = true; // header 未到先按本地配置解；配错由 decode 报
    try {
      const chunk = this.config.codec.decode({ payload: body, sampleCount: body.length / this.config.codec.channels });
      this.stats.decoded++;
      this.chunkHandler?.(chunk);
    } catch (e) {
      if (e instanceof AudioCodecError) {
        this.stats.decodeErrors++;
        return;
      }
      throw e;
    }
  }

  private checkHeader(body: Uint8Array): void {
    let parsed: StreamHeaderPayload;
    try {
      parsed = JSON.parse(new TextDecoder().decode(body)) as StreamHeaderPayload;
    } catch {
      this.stats.decodeErrors++;
      return;
    }
    const c = this.config.codec;
    if (parsed.codec !== c.name || parsed.sampleRate !== c.sampleRate || parsed.channels !== c.channels || parsed.samplesPerPacket !== c.samplesPerPacket) {
      // 对端配错：置位停解（不向 transport 回调抛异常），消费端经 stats 察觉。
      this.stats.headerMismatch = true;
      return;
    }
    this.headerChecked = true;
  }
}
