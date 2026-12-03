import type { MediaFrame, TransportDirection } from '../types.js';
import type { FrameTransport } from './transport.js';
import type { PollableTransport } from './clipboard.js';
import {
  buildAckMessage,
  buildChunkMessage,
  buildDoneMessage,
  buildEndMessage,
  buildRetransmitMessage,
  buildStartMessage,
  crc32,
  isProtocolMessage,
  parseClipboardText,
  type ScpMessage,
} from './scp.js';

/**
 * SCP/USCP 剪贴板传输适配器（L1 第二协议证明件，从协议规范重写）。
 *
 * 帧语义映射（MediaFrame ⇄ SCP）：
 *   START = 连接宣告（流头）/ CHUNK = 数据帧（Base64 文件分块）/ END = 校验收尾
 *   （CRC32，随流尾）/ DONE = 会话完成（参考实现 ×3 可靠发送）/ RETRANSMIT =
 *   对端 gap 事件的重传请求（onGap → sendRetransmit——可靠性策略插槽的 SCP 形态）。
 *
 * 介质 = 系统剪贴板：writeText 写 / readText 读（无推送语义）→ PollableTransport，
 * 宿主按拍驱动 poll()。无连接广播：不建连，open/close 为空转（生命周期兼容）。
 * direction = half-duplex（剪贴板同一时刻只有一份内容，天然走谈）。
 */

export interface ScpClipboard {
  readText(): Promise<string>;
  writeText(text: string): Promise<void>;
  /** 单次写入的协议文本字节上限（guestinfo 走 spawn 命令行，超长即 ENAMETOOLONG）；缺省不限。 */
  maxWriteBytes?: number;
}

/** 纯内存剪贴板（单测/回路底座；真实实现接 electron clipboard / w32 等）。 */
export class MemoryClipboard implements ScpClipboard {
  private content = '';
  writeCount = 0;
  async readText(): Promise<string> {
    return this.content;
  }
  async writeText(text: string): Promise<void> {
    this.content = text;
    this.writeCount++;
  }
}

export interface ScpTransportOptions {
  clipboard?: ScpClipboard;
  /** 读剪贴板去重窗口：同文本连读不重复投帧（广播介质按拍重读是常态）。 */
  dedupe?: boolean;
  mode?: 'SCP' | 'USCP';
}

export class ScpTransport implements FrameTransport, PollableTransport {
  readonly name = 'scp-clipboard';
  readonly direction: TransportDirection = 'half-duplex';
  readonly maxPayloadBytes = 2 * 1024 * 1024; // 对齐参考实现 chunkSize 上限 2MB
  private handlers = new Set<(frame: MediaFrame) => void>();
  private lastEmitted: string | null = null;
  private nextSeq = 0;
  private readonly clipboard: ScpClipboard;
  private readonly dedupe: boolean;
  private readonly mode: 'SCP' | 'USCP';

  constructor(options: ScpTransportOptions = {}) {
    this.clipboard = options.clipboard ?? new MemoryClipboard();
    this.dedupe = options.dedupe ?? true;
    this.mode = options.mode ?? 'SCP';
  }

  async open(): Promise<void> {}
  async close(): Promise<void> {}

  /** 发一帧 = 把 payload（SCP 文本）写进剪贴板；seq 由本端分配（走谈门管顺序）。 */
  send(frame: MediaFrame): void {
    void (async () => {
      try {
        await this.clipboard.writeText(new TextDecoder().decode(frame.payload));
      } catch {
        /* 不可靠语义：写失败不上抛 */
      }
    })();
  }

  /** 业务便捷口：一次写一份完整协议消息进剪贴板。 */
  async writeMessage(message: string): Promise<void> {
    await this.clipboard.writeText(message);
  }

  sendStart(transferId: string, fileIndex: number, filename: string, totalChunks: number, fileSize: number, mimeType: string): void {
    void this.writeMessage(buildStartMessage(transferId, fileIndex, filename, totalChunks, fileSize, mimeType, this.mode)).catch(() => {});
  }

  /** 发一个 CHUNK（bytes → base64 内联）；返回协议文本（测试断言用）。 */
  sendChunk(transferId: string, fileIndex: number, seqNum: number, totalChunks: number, data: Uint8Array): string {
    const base64 = Buffer.from(data).toString('base64');
    const text = buildChunkMessage(transferId, fileIndex, seqNum, totalChunks, data.length, base64, this.mode);
    void this.writeMessage(text).catch(() => {});
    return text;
  }

  sendEnd(transferId: string, fileIndex: number, fullData: Uint8Array): void {
    const checksum = this.mode === 'SCP' ? crc32(fullData) : '0';
    void this.writeMessage(buildEndMessage(transferId, fileIndex, checksum, this.mode)).catch(() => {});
  }

  sendDone(transferId: string, fileCount: number): void {
    void this.writeMessage(buildDoneMessage(transferId, fileCount, this.mode)).catch(() => {});
  }

  /** gap 响应：请求对端从 fromSeq 起重传（FrameReceiver gap 事件在此升级为 RETRANSMIT）。 */
  sendRetransmit(transferId: string, fileIndex: number, fromSeq: number): void {
    void this.writeMessage(buildRetransmitMessage(transferId, fileIndex, fromSeq, this.mode)).catch(() => {});
  }

  /** 收尾回执：文件定论（收齐校验过 / 校验败）时回报发送方。nextSeq = 累积确认（TCP 档滑窗）。 */
  sendAck(transferId: string, fileIndex: number, ok: boolean, nextSeq?: number): void {
    void this.writeMessage(buildAckMessage(transferId, fileIndex, ok, this.mode, nextSeq)).catch(() => {});
  }

  /** 同步拉取面（PollableTransport）：返回上次 pollAsync 的缓存帧。 */
  poll(): MediaFrame[] {
    const out = this.pendingFrames;
    this.pendingFrames = [];
    return out;
  }

  private pendingFrames: MediaFrame[] = [];

  /** 异步拉取真身：读剪贴板 → 解析 → 帧；宿主按拍 await 后经 poll() 同步消费。 */
  async pollAsync(): Promise<MediaFrame[]> {
    let text: string;
    try {
      text = await this.clipboard.readText();
    } catch {
      return [];
    }
    if (!text || !isProtocolMessage(text)) return [];
    if (this.dedupe && text === this.lastEmitted) return [];
    this.lastEmitted = text;
    this.pendingFrames = parseClipboardText(text).map((m) => this.messageToFrame(m));
    return this.pendingFrames;
  }

  private messageToFrame(m: ScpMessage): MediaFrame {
    return {
      streamId: 1,
      // CHUNK 的协议序号就是重排依据；控制帧（START/END/DONE/RETRANSMIT）不经重排——
      // seq 置 0 由接收会话直通解析（ScpReceiver 按 type 分流）。
      seq: m.type === 'CHUNK' ? m.seqNum : 0,
      timestampMs: Date.now() >>> 0,
      payload: new TextEncoder().encode(scpTextOf(m)),
      last: m.type === 'DONE',
    };
  }

  onFrame(handler: (frame: MediaFrame) => void): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  /** 测试钩子：手工注入一帧（绕过剪贴板）。 */
  emit(frame: MediaFrame): void {
    for (const h of this.handlers) h(frame);
  }

  /** 拉取驱动：宿主拍内调用——异步读 + 分发进 onFrame。 */
  async tick(): Promise<void> {
    const frames = await this.pollAsync();
    for (const f of frames) {
      for (const h of this.handlers) h(f);
    }
    void this.nextSeq; // 保留：将来实现本地 seq 打点
  }
}

function scpTextOf(m: ScpMessage): string {
  switch (m.type) {
    case 'START':
      return buildStartMessage(m.transferId, m.fileIndex, m.filename, m.totalChunks, m.fileSize, m.mimeType, m.mode);
    case 'CHUNK':
      return buildChunkMessage(m.transferId, m.fileIndex, m.seqNum, m.totalChunks, m.payloadSize, m.base64Data, m.mode);
    case 'END':
      return buildEndMessage(m.transferId, m.fileIndex, m.checksum, m.mode);
    case 'DONE':
      return buildDoneMessage(m.transferId, m.fileCount, m.mode);
    case 'RETRANSMIT':
      return buildRetransmitMessage(m.transferId, m.fileIndex, m.fromSeq, m.mode);
    case 'ACK':
      return buildAckMessage(m.transferId, m.fileIndex, m.ok, m.mode, m.nextSeq);
  }
}
