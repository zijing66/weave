/**
 * 剪贴板介质对传输抽象的反哺（如实记录）：
 *
 * 系统剪贴板是「无连接广播 + 轮询拉取」介质——与 socket 的「有连接推送」正交。
 * FrameTransport 原假定 open() 后 onFrame 由实现内部推送；剪贴板没有推送语义
 * （Web Clipboard API 只能读，无变化事件），适配器只能轮询。据此抽象接口补
 * `poll()` 可选方法：
 *
 * - 有推送能力的实现不实现它（缺省语义 = 帧自到）；
 * - 纯拉取介质实现它，返回本拍读到的全部帧；宿主按拍驱动（`TransportSession`
 *   的 ticker 顺带调 poll）。
 *
 * 同类介质：文件系统目录扫描、邮件箱、消息队列拉模式消费者。
 */

import type { MediaFrame } from '../types.js';

/** 可选的拉取面：纯拉取介质（剪贴板等）实现；宿主按拍驱动。 */
export interface PollableTransport {
  /** 本拍拉到的帧（可能为空）。不抛异常——拉取失败由实现内部消化（可 onError）。 */
  poll(): MediaFrame[];
}

/** 判断某 transport 是否支持拉取（宿主 ticker 判据）。 */
export function isPollable(t: unknown): t is PollableTransport {
  return typeof (t as PollableTransport).poll === 'function';
}
