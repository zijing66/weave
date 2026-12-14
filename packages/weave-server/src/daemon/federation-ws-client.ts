import { createHash, randomBytes } from 'node:crypto';
import { connect as tlsConnect } from 'node:tls';
import type { Duplex } from 'node:stream';
import { writeClientFrame } from '../runtime/terminal/ws-frame.js';
import type { PeerEndpoint } from './federation-client.js';

/**
 * 联邦出站 WS 客户端（画面信令/帧中继用）：与 peerRequest 同一条 TOFU 纪律——
 * 自签证书按 peer 指纹 pin，握手完成即比对，不匹配立即断连。RFC6455 客户端
 * 子集：文本/二进制收、掩码发、ping→pong、close。
 */

export interface PeerWs {
  sendText: (text: string) => void;
  close: () => void;
}

export interface PeerWsHandlers {
  onText: (text: string) => void;
  onBinary: (data: Buffer) => void;
  onClose: () => void;
}

export function connectPeerWebSocket(
  peer: PeerEndpoint,
  path: string,
  token: string,
  handlers: PeerWsHandlers,
): Promise<PeerWs> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let upgraded = false;
    const key = randomBytes(16).toString('base64');
    const expectedAccept = createHash('sha1')
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    const socket = tlsConnect({
      host: peer.host,
      port: peer.port,
      servername: peer.host,
      rejectUnauthorized: false,
      checkServerIdentity: (_host, cert) => {
        if (!peer.fingerprint) return undefined;
        const actual = createHash('sha256').update(cert.raw).digest('hex');
        if (actual && actual.toLowerCase() === peer.fingerprint.toLowerCase()) return undefined;
        const err = new Error('peer certificate fingerprint mismatch') as Error & { code?: string };
        err.code = 'CERT_FINGERPRINT_MISMATCH';
        return err;
      },
    });
    socket.setNoDelay(true);
    socket.once('secureConnect', () => {
      socket.write(
        `GET ${path} HTTP/1.1\r\n` +
          `Host: ${peer.host}:${peer.port}\r\n` +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          `Sec-WebSocket-Key: ${key}\r\n` +
          'Sec-WebSocket-Version: 13\r\n' +
          `Authorization: Bearer ${token}\r\n` +
          '\r\n',
      );
    });
    socket.once('error', (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
    socket.once('close', () => {
      if (!settled) {
        settled = true;
        reject(new Error('peer closed before upgrade'));
      } else if (upgraded) handlers.onClose();
    });

    let head = Buffer.alloc(0);
    const onHandshakeData = (chunk: Buffer): void => {
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf('\r\n\r\n');
      if (end < 0) return;
      const header = head.subarray(0, end).toString('latin1');
      const rest = head.subarray(end + 4);
      socket.off('data', onHandshakeData);
      if (!/^HTTP\/1\.1 101/i.test(header)) {
        settled = true;
        reject(new Error(`peer upgrade failed: ${header.split('\r\n')[0] ?? 'unknown'}`));
        socket.destroy();
        return;
      }
      const accept = /sec-websocket-accept:\s*(\S+)/i.exec(header)?.[1];
      if (accept !== expectedAccept) {
        settled = true;
        reject(new Error('bad websocket accept'));
        socket.destroy();
        return;
      }
      settled = true;
      upgraded = true;
      resolve({
        sendText: (text) => {
          if (!socket.destroyed) writeClientFrame(socket, 0x1, text);
        },
        close: () => {
          if (socket.destroyed) return;
          const payload = Buffer.allocUnsafe(2);
          payload.writeUInt16BE(1000);
          writeClientFrame(socket, 0x8, payload);
          socket.end();
        },
      });
      if (rest.length > 0) readFrames(rest);
      socket.on('data', readFrames);
    };
    socket.on('data', onHandshakeData);

    let buf = Buffer.alloc(0);
    function readFrames(chunk: Buffer): void {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        const frame = parseServerFrame(buf);
        if (!frame) break;
        buf = buf.subarray(frame.consumed);
        if (frame.opcode === 0x1) handlers.onText(frame.payload.toString('utf8'));
        else if (frame.opcode === 0x2) handlers.onBinary(frame.payload);
        else if (frame.opcode === 0x8) {
          socket.end();
          return;
        } else if (frame.opcode === 0x9 && !socket.destroyed) writeClientFrame(socket, 0xa, frame.payload);
      }
    }
  });
}

function parseServerFrame(buf: Buffer): { opcode: number; payload: Buffer; consumed: number } | null {
  if (buf.length < 2) return null;
  const opcode = buf[0]! & 0x0f;
  const masked = (buf[1]! & 0x80) !== 0;
  let len = buf[1]! & 0x7f;
  let off = 2;
  if (len === 126) {
    if (buf.length < 4) return null;
    len = buf.readUInt16BE(2);
    off = 4;
  } else if (len === 127) {
    if (buf.length < 10) return null;
    len = Number(buf.readBigUInt64BE(2));
    off = 10;
  }
  const maskLen = masked ? 4 : 0;
  if (buf.length < off + maskLen + len) return null;
  let payload = buf.subarray(off + maskLen, off + maskLen + len);
  if (masked) {
    const mask = buf.subarray(off, off + 4);
    const out = Buffer.allocUnsafe(len);
    for (let i = 0; i < len; i++) out[i] = payload[i]! ^ mask[i % 4]!;
    payload = out;
  }
  return { opcode, payload, consumed: off + maskLen + len };
}

export type { Duplex };
