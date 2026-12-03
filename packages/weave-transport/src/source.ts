import type { PcmChunk } from './audio/codec.js';

/**
 * L3 采集源插件接口（规划锚点，Horizon 采集器为第一个规划实现）：
 * 插件只依赖这里与 PcmChunk，不感知 wa-frame/RTP/任何协议名。
 */
export interface AudioSourcePlugin {
  readonly id: string;
  start(sink: AudioSourceSink): Promise<void>;
  stop(): Promise<void>;
}

export interface AudioSourceSink {
  /** 捕获线程每拍推送；门面内部走 L2 编码 + L1 发送。 */
  writePcm(chunk: PcmChunk): void;
  /** 采集异常上报（设备拔出/进程退出等），门面负责收尾会话。 */
  onError(err: Error): void;
}
