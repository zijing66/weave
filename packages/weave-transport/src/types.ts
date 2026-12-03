/** 传输层货币：协议无关的媒体帧，payload 对传输层不透明。 */
export interface MediaFrame {
  /** u16；一条会话可多流，v1 单流恒 1。 */
  streamId: number;
  /** u32 单调递增，发送侧分配；回绕安全比较（int32 差值）。 */
  seq: number;
  /** u32，首样本/首字节逻辑时刻，毫秒；回绕安全。 */
  timestampMs: number;
  /** 上层语义，传输层不解包。 */
  payload: Uint8Array;
  /** 流末帧标志（wa-frame 头 flags bit0 承载）。 */
  last?: boolean;
}

/** 丢包缺口：接收侧重排超时后对缺段的上报。 */
export interface StreamGap {
  streamId: number;
  /** 缺口起始 seq（含）。 */
  fromSeq: number;
  count: number;
  /** 缺口时长，按缺帧 timestamp 差推算。 */
  durationMs: number;
}

/**
 * 双工形态（对标 WebRTC SDP direction：sendrecv / sendonly / recvonly / inactive）：
 * duplex = 收发独立管线；half-duplex = 走谈门（PTT，同刻只一侧发）；
 * simplex = 单向（发送侧只见 send 生效、接收侧只见 onFrame 到达）。
 */
export type TransportDirection = 'duplex' | 'half-duplex' | 'simplex';

export type TransportState = 'opening' | 'open' | 'closed' | 'error';

export interface ReceiverStats {
  received: number;
  delivered: number;
  lost: number;
  reordered: number;
  lateDropped: number;
}

export interface ReceiverConfig {
  /** 等迟到帧的窗口，超时按丢包处理。 */
  reorderTimeoutMs?: number;
  /** 重排缓冲深度上限，超出立即放行最老帧。 */
  maxReorderDepth?: number;
}

export const DEFAULT_RECEIVER_CONFIG: Required<ReceiverConfig> = {
  reorderTimeoutMs: 40,
  maxReorderDepth: 16,
};

/** u32 回绕安全差值：a - b（int32 语义）。 */
export function seqDiff(a: number, b: number): number {
  return ((a - b) | 0) as number;
}
