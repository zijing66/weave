import { crc32, parseMessage, type ScpMessage } from './scp.js';
import type { MediaFrame } from '../types.js';

/**
 * SCP 接收会话：文件型批量传输的重组与校验（非实时载荷——普适性证明）。
 * 帧进（从 ScpTransport 的 onFrame / poll 驱动）→ 按消息类型分流：
 *   START → 开新文件（重置缓冲）
 *   CHUNK → 存块（seq 缺口容忍——END 时统一检测）
 *   END   → 缺块检测：全齐 → CRC32 校验（USCP 跳过）→ complete / 校验败 failed
 *           缺块 → 提 RETRANSMIT（发送侧重传路径由单测桩验证）
 *   DONE  → 会话完成（幂等）
 *   RETRANSMIT → 上报给发送会话（重传请求事件）
 *   ACK   → 上报给发送会话（收尾回执；对端可靠确认）
 *
 * 回执纪律：文件定论（complete / failed）那一刻上报 onAckSend 事件——发送会话据此
 * 把广播升级为可靠传输（未确认窗 + 超时降级）。
 */
export interface ScpFileState {
  transferId: string;
  fileIndex: number;
  filename: string;
  totalChunks: number;
  fileSize: number;
  mimeType: string;
  chunks: Map<number, Uint8Array>;
  status: 'receiving' | 'complete' | 'failed';
  checksumOk: boolean | null;
}

export interface ScpReceiverEvents {
  onFileComplete?: (file: ScpFileState, data: Uint8Array) => void;
  onFileFailed?: (file: ScpFileState, reason: string) => void;
  onRetransmitNeeded?: (transferId: string, fileIndex: number, missingSeqs: number[]) => void;
  onRetransmitRequest?: (transferId: string, fileIndex: number, fromSeq: number) => void;
  onDone?: (transferId: string, fileCount: number) => void;
  /** 收到对端 ACK（收尾回执）：发送会话据此标记该文件已确认。nextSeq = 累积确认。 */
  onAckReceived?: (transferId: string, fileIndex: number, ok: boolean, nextSeq?: number) => void;
  /** 文件定论（收齐/校验败），建议发送 ACK 回执。nextSeq = 累积确认（缺省纯收尾）。 */
  onAckSend?: (transferId: string, fileIndex: number, ok: boolean, nextSeq?: number) => void;
  /** CHUNK 到达（TCP 档逐块累积确认用）：seqNum + 当前连续收齐到的下一块序号。 */
  onChunk?: (transferId: string, fileIndex: number, seqNum: number, contiguousUpTo: number) => void;
}

export class ScpReceiver {
  private files = new Map<string, ScpFileState>(); // key = transferId:fileIndex
  private completed = new Set<string>();
  private doneTransfers = new Set<string>();

  constructor(private readonly events: ScpReceiverEvents = {}) {}

  /** 剪贴板文本直入（适配器解析前可先走这里——golden case 单测用）。 */
  pushText(text: string): void {
    const msg = parseMessage(text.trim());
    if (msg) this.handle(msg);
  }

  /** 帧入口：payload 是 SCP 文本（ScpTransport.messageToFrame 产物）。 */
  pushFrame(frame: MediaFrame): void {
    const msg = parseMessage(new TextDecoder().decode(frame.payload));
    if (msg) this.handle(msg);
  }

  fileOf(transferId: string, fileIndex: number): ScpFileState | undefined {
    return this.files.get(`${transferId}:${fileIndex}`);
  }

  isDone(transferId: string): boolean {
    return this.doneTransfers.has(transferId);
  }

  private handle(m: ScpMessage): void {
    switch (m.type) {
      case 'START':
        this.files.set(`${m.transferId}:${m.fileIndex}`, {
          transferId: m.transferId,
          fileIndex: m.fileIndex,
          filename: m.filename,
          totalChunks: m.totalChunks,
          fileSize: m.fileSize,
          mimeType: m.mimeType,
          chunks: new Map(),
          status: 'receiving',
          checksumOk: null,
        });
        break;
      case 'CHUNK': {
        const file = this.files.get(`${m.transferId}:${m.fileIndex}`);
        if (!file || file.status !== 'receiving') return; // 未宣告/已收尾 → 拒收
        try {
          const bytes = Buffer.from(m.base64Data, 'base64');
          if (bytes.length !== m.payloadSize) {
            this.fail(file, `chunk ${m.seqNum} size mismatch (${bytes.length} != ${m.payloadSize})`);
            return;
          }
          file.chunks.set(m.seqNum, new Uint8Array(bytes));
          // 累积确认面：连续收齐到哪块（TCP 档滑窗据此推进；UDP 档不用）
          let contiguous = 0;
          while (file.chunks.has(contiguous)) contiguous++;
          this.events.onChunk?.(file.transferId, file.fileIndex, m.seqNum, contiguous);
        } catch {
          this.fail(file, `chunk ${m.seqNum} base64 decode failed`);
        }
        break;
      }
      case 'END': {
        const file = this.files.get(`${m.transferId}:${m.fileIndex}`);
        if (!file || file.status !== 'receiving') return;
        const missing: number[] = [];
        for (let s = 0; s < file.totalChunks; s++) {
          if (!file.chunks.has(s)) missing.push(s);
        }
        if (missing.length > 0) {
          this.events.onRetransmitNeeded?.(file.transferId, file.fileIndex, missing);
          return; // 等重传；重传块到达后再次 END 才收尾
        }
        const ok = this.finalize(file, m.checksum);
        // finalize 落定（complete 或 failed）后单点回执；nextSeq = 总块数（全量累积确认）
        this.events.onAckSend?.(file.transferId, file.fileIndex, ok, ok ? file.totalChunks : undefined);
        break;
      }
      case 'DONE': {
        const first = !this.doneTransfers.has(m.transferId);
        this.doneTransfers.add(m.transferId); // 幂等（参考实现 DONE ×3）
        if (first) this.events.onDone?.(m.transferId, m.fileCount);
        break;
      }
      case 'RETRANSMIT':
        this.events.onRetransmitRequest?.(m.transferId, m.fileIndex, m.fromSeq);
        break;
      case 'ACK':
        this.events.onAckReceived?.(m.transferId, m.fileIndex, m.ok, m.nextSeq);
        break;
    }
  }

  /** 重组 + 校验收尾；返回是否收齐（complete）。 */
  private finalize(file: ScpFileState, checksum: string): boolean {
    const total = [...file.chunks.keys()].sort((a, b) => a - b).reduce((n, k) => n + file.chunks.get(k)!.length, 0);
    const data = new Uint8Array(total);
    let off = 0;
    for (const k of [...file.chunks.keys()].sort((a, b) => a - b)) {
      data.set(file.chunks.get(k)!, off);
      off += file.chunks.get(k)!.length;
    }
    if (checksum !== '0') {
      const actual = crc32(data);
      if (actual !== checksum) {
        this.fail(file, `crc32 mismatch (${actual} != ${checksum})`);
        return false;
      }
      file.checksumOk = true;
    } else {
      file.checksumOk = null; // USCP：跳过校验
    }
    file.status = 'complete';
    const key = `${file.transferId}:${file.fileIndex}`;
    if (!this.completed.has(key)) {
      this.completed.add(key);
      this.events.onFileComplete?.(file, data);
    }
    return true;
  }

  private fail(file: ScpFileState, reason: string): void {
    file.status = 'failed';
    this.events.onFileFailed?.(file, reason);
  }
}
