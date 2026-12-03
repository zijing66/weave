/**
 * SCP/USCP 协议编解码（从协议规范重写，自包含，不依赖 light-work 源码）。
 *
 * 消息格式（文本协议，一行一条）：
 *   ::SCP::START::<transferId>::<fileIndex>::<filename>::<totalChunks>::<fileSize>::<mimeType>
 *   ::SCP::CHUNK::<transferId>::<fileIndex>::<seqNum>::<totalChunks>::<payloadSize>::<base64Data>
 *   ::SCP::END::<transferId>::<fileIndex>::<checksum>
 *   ::SCP::DONE::<transferId>::<fileCount>
 *   ::SCP::RETRANSMIT::<transferId>::<fileIndex>::<fromSeq>
 *   ::SCP::ACK::<transferId>::<fileIndex>::<ok|failed>[::<nextSeq>]
 *     nextSeq = 累积确认（已连续收齐到该 seq 之前，即期望的下一块）；缺省 = 无窗口语义
 *     （纯收尾回执）。TCP 档滑窗靠它推进。
 * USCP = 无校验模式（END.checksum 恒 "0"），前缀 ::USCP::。
 *
 * CRC32 = 标准 IEEE 802.3 查表法，输出 8 位小写十六进制（"d41d8cd9" 形）。
 */

export const MAGIC_SCP = '::SCP::';
export const MAGIC_USCP = '::USCP::';

export type ScpMode = 'SCP' | 'USCP';

export type ScpMessage =
  | { type: 'START'; mode: ScpMode; transferId: string; fileIndex: number; filename: string; totalChunks: number; fileSize: number; mimeType: string }
  | { type: 'CHUNK'; mode: ScpMode; transferId: string; fileIndex: number; seqNum: number; totalChunks: number; payloadSize: number; base64Data: string }
  | { type: 'END'; mode: ScpMode; transferId: string; fileIndex: number; checksum: string }
  | { type: 'DONE'; mode: ScpMode; transferId: string; fileCount: number }
  | { type: 'RETRANSMIT'; mode: ScpMode; transferId: string; fileIndex: number; fromSeq: number }
  | { type: 'ACK'; mode: ScpMode; transferId: string; fileIndex: number; ok: boolean; nextSeq?: number };

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c;
  }
  return table;
})();

/** 标准 CRC-32（IEEE 802.3），8 位小写十六进制。 */
export function crc32(data: Uint8Array): string {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    crc = CRC_TABLE[(crc ^ data[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return ((crc ^ 0xffffffff) >>> 0).toString(16).padStart(8, '0');
}

function prefix(mode: ScpMode): string {
  return mode === 'USCP' ? MAGIC_USCP : MAGIC_SCP;
}

export function buildStartMessage(transferId: string, fileIndex: number, filename: string, totalChunks: number, fileSize: number, mimeType: string, mode: ScpMode = 'SCP'): string {
  return `${prefix(mode)}START::${transferId}::${fileIndex}::${encodeURIComponent(filename)}::${totalChunks}::${fileSize}::${encodeURIComponent(mimeType)}`;
}

export function buildChunkMessage(transferId: string, fileIndex: number, seqNum: number, totalChunks: number, payloadSize: number, base64Data: string, mode: ScpMode = 'SCP'): string {
  return `${prefix(mode)}CHUNK::${transferId}::${fileIndex}::${seqNum}::${totalChunks}::${payloadSize}::${base64Data}`;
}

export function buildEndMessage(transferId: string, fileIndex: number, checksum: string, mode: ScpMode = 'SCP'): string {
  return `${prefix(mode)}END::${transferId}::${fileIndex}::${checksum}`;
}

export function buildDoneMessage(transferId: string, fileCount: number, mode: ScpMode = 'SCP'): string {
  return `${prefix(mode)}DONE::${transferId}::${fileCount}`;
}

export function buildRetransmitMessage(transferId: string, fileIndex: number, fromSeq: number, mode: ScpMode = 'SCP'): string {
  return `${prefix(mode)}RETRANSMIT::${transferId}::${fileIndex}::${fromSeq}`;
}

export function buildAckMessage(transferId: string, fileIndex: number, ok: boolean, mode: ScpMode = 'SCP', nextSeq?: number): string {
  return `${prefix(mode)}ACK::${transferId}::${fileIndex}::${ok ? 'ok' : 'failed'}${nextSeq !== undefined ? `::${nextSeq}` : ''}`;
}

export function isProtocolMessage(text: string): boolean {
  return text.startsWith(MAGIC_SCP) || text.startsWith(MAGIC_USCP);
}

/** 解析单条消息；不认得 = null（剪贴板里混着普通文本是常态，不抛）。 */
export function parseMessage(text: string): ScpMessage | null {
  const mode: ScpMode = text.startsWith(MAGIC_USCP) ? 'USCP' : text.startsWith(MAGIC_SCP) ? 'SCP' : null as never;
  if (!mode) return null;
  const parts = text.split('::');
  if (parts.length < 4) return null;
  const msgType = parts[2];
  const fields = parts.slice(3);
  const int = (s: string | undefined): number | null => {
    const n = parseInt(s ?? '', 10);
    return Number.isNaN(n) ? null : n;
  };
  switch (msgType) {
    case 'START': {
      if (fields.length < 6) return null;
      const fileIndex = int(fields[1]);
      const totalChunks = int(fields[3]);
      const fileSize = int(fields[4]);
      if (fileIndex === null || totalChunks === null || fileSize === null) return null;
      return { type: 'START', mode, transferId: fields[0]!, fileIndex, filename: decodeURIComponent(fields[2]!), totalChunks, fileSize, mimeType: decodeURIComponent(fields[5]!) };
    }
    case 'CHUNK': {
      if (fields.length < 6) return null;
      const fileIndex = int(fields[1]);
      const seqNum = int(fields[2]);
      const totalChunks = int(fields[3]);
      const payloadSize = int(fields[4]);
      if (fileIndex === null || seqNum === null || totalChunks === null || payloadSize === null) return null;
      // base64 自身可能含 '=' 填充但不含 ':'，rest 拼回只为防御性（与参考实现同形）
      return { type: 'CHUNK', mode, transferId: fields[0]!, fileIndex, seqNum, totalChunks, payloadSize, base64Data: fields.slice(5).join('::') };
    }
    case 'END': {
      if (fields.length < 3) return null;
      const fileIndex = int(fields[1]);
      if (fileIndex === null) return null;
      return { type: 'END', mode, transferId: fields[0]!, fileIndex, checksum: fields[2]! };
    }
    case 'DONE': {
      if (fields.length < 2) return null;
      const fileCount = int(fields[1]);
      if (fileCount === null) return null;
      return { type: 'DONE', mode, transferId: fields[0]!, fileCount };
    }
    case 'RETRANSMIT': {
      if (fields.length < 3) return null;
      const fileIndex = int(fields[1]);
      const fromSeq = int(fields[2]);
      if (fileIndex === null || fromSeq === null) return null;
      return { type: 'RETRANSMIT', mode, transferId: fields[0]!, fileIndex, fromSeq };
    }
    case 'ACK': {
      if (fields.length < 3) return null;
      const fileIndex = int(fields[1]);
      if (fileIndex === null) return null;
      let nextSeq: number | undefined;
      if (fields[3] !== undefined) {
        const n = int(fields[3]);
        if (n === null) return null;
        nextSeq = n;
      }
      return { type: 'ACK', mode, transferId: fields[0]!, fileIndex, ok: fields[2]! !== 'failed', nextSeq };
    }
    default:
      return null;
  }
}

/** 多行剪贴板文本 → 全部有效协议消息。 */
export function parseClipboardText(text: string): ScpMessage[] {
  const out: ScpMessage[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed) {
      const msg = parseMessage(trimmed);
      if (msg) out.push(msg);
    }
  }
  return out;
}
