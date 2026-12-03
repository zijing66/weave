import type { MediaFrame, TransportDirection, TransportState } from '../types.js';

/**
 * 传输协议抽象：连接管理、帧收发、会话生命周期归实现；可靠性/乱序策略
 * 由接收管线（FrameReceiver）统一兜底，实现不承诺有序、不承诺必达。
 * 事件驱动面 = onFrame / onError / onStateChange（回调注册，裁决 6.1）。
 */
export interface FrameTransport {
  readonly name: string;
  /** 双工形态声明（session 据此启停走谈门）。 */
  readonly direction: TransportDirection;
  /** 单帧 payload 上限；undefined = 不限。 */
  readonly maxPayloadBytes?: number;
  open(): Promise<void>;
  close(): Promise<void>;
  /** 不可靠语义：调用即认为已交给协议栈；网络异常实现内部吞掉（可经 onError 上报）。 */
  send(frame: MediaFrame): void;
  /** 返回退订函数。 */
  onFrame(handler: (frame: MediaFrame) => void): () => void;
  /** 返回退订函数；缺省 = 该传输无错误通道。 */
  onError?(handler: (err: Error) => void): () => void;
  /** 生命周期状态事件；缺省 = 无状态上报（视作静默 open/close）。 */
  onStateChange?(handler: (state: TransportState) => void): () => void;
}
