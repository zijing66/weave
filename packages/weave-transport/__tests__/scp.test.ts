import { describe, expect, it } from 'vitest';
import {
  MAGIC_SCP,
  MAGIC_USCP,
  buildAckMessage,
  buildChunkMessage,
  buildDoneMessage,
  buildEndMessage,
  buildRetransmitMessage,
  buildStartMessage,
  crc32,
  isProtocolMessage,
  parseClipboardText,
  parseMessage,
} from '../src/transport/scp.js';
import { MemoryClipboard, ScpTransport } from '../src/transport/scp-transport.js';
import { ScpReceiver } from '../src/transport/scp-receiver.js';

/** golden case：与 light-work 参考实现的帧文本互解（协议规范对拍）。 */
const GOLDEN_START = '::SCP::START::t-42::0::report%20v2.pdf::4::1000::application%2Fpdf';
const GOLDEN_CHUNK = '::SCP::CHUNK::t-42::0::2::4::7::aGVsbG8=';
const GOLDEN_END = '::SCP::END::t-42::0::3610a686'; // crc32('hello')
const GOLDEN_DONE = '::SCP::DONE::t-42::1';
const GOLDEN_RETRANSMIT = '::SCP::RETRANSMIT::t-42::0::3';

describe('SCP 协议编解码（golden case 互解）', () => {
  it('参考实现的帧文本 → 解析出语义等价消息', () => {
    const start = parseMessage(GOLDEN_START);
    expect(start).toMatchObject({ type: 'START', transferId: 't-42', fileIndex: 0, filename: 'report v2.pdf', totalChunks: 4, fileSize: 1000, mimeType: 'application/pdf' });
    const chunk = parseMessage(GOLDEN_CHUNK);
    expect(chunk).toMatchObject({ type: 'CHUNK', transferId: 't-42', seqNum: 2, totalChunks: 4, payloadSize: 7, base64Data: 'aGVsbG8=' });
    expect(parseMessage(GOLDEN_END)).toMatchObject({ type: 'END', transferId: 't-42', fileIndex: 0, checksum: '3610a686' });
    expect(parseMessage(GOLDEN_DONE)).toMatchObject({ type: 'DONE', transferId: 't-42', fileCount: 1 });
    expect(parseMessage(GOLDEN_RETRANSMIT)).toMatchObject({ type: 'RETRANSMIT', transferId: 't-42', fileIndex: 0, fromSeq: 3 });
  });

  it('本实现生成的帧文本 → 参考实现文法（逐字段对拍 golden）', () => {
    expect(buildStartMessage('t-42', 0, 'report v2.pdf', 4, 1000, 'application/pdf')).toBe(GOLDEN_START);
    expect(buildChunkMessage('t-42', 0, 2, 4, 7, 'aGVsbG8=')).toBe(GOLDEN_CHUNK);
    expect(buildEndMessage('t-42', 0, '3610a686')).toBe(GOLDEN_END);
    expect(buildDoneMessage('t-42', 1)).toBe(GOLDEN_DONE);
    expect(buildRetransmitMessage('t-42', 0, 3)).toBe(GOLDEN_RETRANSMIT);
  });

  it('非协议文本不认（剪贴板混排常态）', () => {
    expect(isProtocolMessage('随便复制的文字')).toBe(false);
    expect(parseMessage('随便复制的文字')).toBeNull();
    expect(parseMessage('::SCP::UNKNOWN::x')).toBeNull();
    expect(parseClipboardText('普通文字\n\n另一行')).toEqual([]);
  });

  it('多行剪贴板混排：只收协议行', () => {
    const msgs = parseClipboardText(`先复制点东西\n${GOLDEN_START}\n${GOLDEN_CHUNK}\n::SCP::BROKEN::1::2`);
    expect(msgs.map((m) => m.type)).toEqual(['START', 'CHUNK']);
  });

  it('CRC32：标准 IEEE 向量（空串 00000000 / hello 3610a686 / 123456789 → cbf43926）', () => {
    expect(crc32(new Uint8Array(0))).toBe('00000000');
    expect(crc32(new TextEncoder().encode('hello'))).toBe('3610a686');
    expect(crc32(new TextEncoder().encode('123456789'))).toBe('cbf43926');
  });

  it('USCP 模式：前缀 ::USCP::、END.checksum 恒 0', () => {
    expect(buildEndMessage('t', 0, '0', 'USCP')).toBe('::USCP::END::t::0::0');
    const msg = parseMessage('::USCP::DONE::t::2');
    expect(msg).toMatchObject({ type: 'DONE', mode: 'USCP', fileCount: 2 });
  });

  it('roundtrip：build → parse 语义等价（中文文件名经 URI 编码）', () => {
    const text = buildStartMessage('t中', 1, '报表 最终版.xlsx', 2, 2048, 'text/plain');
    expect(parseMessage(text)).toMatchObject({ filename: '报表 最终版.xlsx', mimeType: 'text/plain' });
  });
});

describe('ScpTransport（剪贴板介质，PollableTransport）', () => {
  it('sendChunk 写剪贴板 → pollAsync 拉回同帧（roundtrip）', async () => {
    const clip = new MemoryClipboard();
    const tx = new ScpTransport({ clipboard: clip });
    const rx = new ScpTransport({ clipboard: clip });
    const got: string[] = [];
    rx.onFrame((f) => got.push(new TextDecoder().decode(f.payload)));

    const chunkText = tx.sendChunk('t1', 0, 0, 1, new TextEncoder().encode('payload-bytes'));
    await tx.tick();
    await rx.tick();
    expect(got).toEqual([chunkText]);
    // 去重窗口：剪贴板没变，再拉不重投
    await rx.tick();
    expect(got).toHaveLength(1);
  });

  it('direction = half-duplex（剪贴板天然走谈）', () => {
    expect(new ScpTransport().direction).toBe('half-duplex');
  });

  it('写失败不上抛（不可靠语义）', async () => {
    const failing: MemoryClipboard & { writeText(): Promise<void> } = Object.assign(new MemoryClipboard(), {
      writeText: async () => {
        throw new Error('clipboard busy');
      },
    });
    const tx = new ScpTransport({ clipboard: failing });
    expect(() =>
      tx.send({ streamId: 1, seq: 0, timestampMs: 0, payload: new TextEncoder().encode('::SCP::DONE::t::0') }),
    ).not.toThrow();
    await new Promise((r) => setTimeout(r, 10)); // 让 fire-and-forget 落地
  });
});

describe('ScpReceiver（文件型批量传输重组）', () => {
  const fileBytes = new TextEncoder().encode('hello clip world'); // 16 bytes
  const chunkOf = (i: number, size: number) => fileBytes.slice(i * size, (i + 1) * size);

  function feed(receiver: ScpReceiver, tx: ScpTransport, chunkSize: number): void {
    const total = Math.ceil(fileBytes.length / chunkSize);
    tx.sendStart('tx1', 0, 'note.txt', total, fileBytes.length, 'text/plain');
    for (let s = 0; s < total; s++) tx.sendChunk('tx1', 0, s, total, chunkOf(s, chunkSize));
    tx.sendEnd('tx1', 0, fileBytes);
    tx.sendDone('tx1', 1);
  }

  it('完整传输：8 字节×2 块 → CRC32 过 → complete，数据逐字节还原', async () => {
    const clip = new MemoryClipboard();
    const tx = new ScpTransport({ clipboard: clip });
    const rx = new ScpTransport({ clipboard: clip });
    const receiver = new ScpReceiver({
      onFileComplete: (file, data) => {
        expect(file.status).toBe('complete');
        expect(Array.from(data)).toEqual(Array.from(fileBytes));
      },
    });
    receiver.pushText(buildStartMessage('tx1', 0, 'note.txt', 2, fileBytes.length, 'text/plain'));
    for (const s of [0, 1]) {
      const base64 = Buffer.from(chunkOf(s, 8)).toString('base64');
      receiver.pushText(buildChunkMessage('tx1', 0, s, 2, chunkOf(s, 8).length, base64));
    }
    receiver.pushText(buildEndMessage('tx1', 0, crc32(fileBytes)));
    receiver.pushText(buildDoneMessage('tx1', 1));
    expect(receiver.fileOf('tx1', 0)!.status).toBe('complete');
    expect(receiver.isDone('tx1')).toBe(true);
    void tx; void rx;
  });

  it('缺块：END 时报 RETRANSMIT 需求（缺哪些 seq）；补齐后再次 END 收尾', () => {
    const missing: number[][] = [];
    const receiver = new ScpReceiver({
      onRetransmitNeeded: (_t, _f, seqs) => missing.push(seqs),
      onFileComplete: () => {},
    });
    receiver.pushText(buildStartMessage('tx2', 0, 'a.bin', 3, 30, 'application/octet-stream'));
    for (const s of [0, 2]) {
      const data = new Uint8Array(10).fill(s);
      receiver.pushText(buildChunkMessage('tx2', 0, s, 3, 10, Buffer.from(data).toString('base64')));
    }
    receiver.pushText(buildEndMessage('tx2', 0, '0'));
    expect(missing).toEqual([[1]]); // seq1 缺
    // 重传块到达 + 再次 END → 收尾（USCP 跳过 CRC）
    const data = new Uint8Array(10).fill(1);
    receiver.pushText(buildChunkMessage('tx2', 0, 1, 3, 10, Buffer.from(data).toString('base64'), 'USCP'));
    void data;
    receiver.pushText(buildEndMessage('tx2', 0, '0', 'USCP'));
    expect(receiver.fileOf('tx2', 0)!.status).toBe('complete');
  });

  it('CRC32 不符 → failed（坏数据不装作完好）', () => {
    const failed: string[] = [];
    const receiver = new ScpReceiver({ onFileFailed: (_f, reason) => failed.push(reason) });
    receiver.pushText(buildStartMessage('tx3', 0, 'x', 1, 5, 'text/plain'));
    receiver.pushText(buildChunkMessage('tx3', 0, 0, 1, 5, Buffer.from(new TextEncoder().encode('wrong')).toString('base64')));
    receiver.pushText(buildEndMessage('tx3', 0, crc32(new TextEncoder().encode('right'))));
    expect(receiver.fileOf('tx3', 0)!.status).toBe('failed');
    expect(failed[0]).toContain('crc32 mismatch');
  });

  it('payloadSize 与 base64 解码长度不符 → failed（错误即停收）', () => {
    const failed: string[] = [];
    const receiver = new ScpReceiver({ onFileFailed: (_f, reason) => failed.push(reason) });
    receiver.pushText(buildStartMessage('tx4', 0, 'x', 1, 5, 'text/plain'));
    receiver.pushText(buildChunkMessage('tx4', 0, 0, 1, 99, Buffer.from('ab').toString('base64')));
    expect(receiver.fileOf('tx4', 0)!.status).toBe('failed');
    expect(failed[0]).toContain('size mismatch');
  });

  it('DONE 幂等（×3 只触发一次 onDone）', () => {
    const dones: number[] = [];
    const receiver = new ScpReceiver({ onDone: (_t, count) => dones.push(count) });
    for (let i = 0; i < 3; i++) receiver.pushText(buildDoneMessage('tx5', 2));
    expect(dones).toEqual([2]);
  });

  it('RETRANSMIT 请求上报给发送会话（对端 gap 的响应路径）', () => {
    const requests: [string, number, number][] = [];
    const receiver = new ScpReceiver({ onRetransmitRequest: (t, f, s) => requests.push([t, f, s]) });
    receiver.pushText(GOLDEN_RETRANSMIT);
    expect(requests).toEqual([['t-42', 0, 3]]);
  });

  it('ACK 回执：收齐校验过建议发 ok，CRC 败建议发 failed；对端 ACK 上报发送会话', () => {
    // 收齐 → onAckSend ok
    const acks: [string, number, boolean][] = [];
    const receiver = new ScpReceiver({
      onFileComplete: () => {},
      onAckSend: (t, f, ok) => acks.push([t, f, ok]),
    });
    receiver.pushText(buildStartMessage('tx6', 0, 'a.bin', 1, 4, 'application/octet-stream'));
    receiver.pushText(buildChunkMessage('tx6', 0, 0, 1, 4, Buffer.from([1, 2, 3, 4]).toString('base64')));
    receiver.pushText(buildEndMessage('tx6', 0, crc32(Buffer.from([1, 2, 3, 4]))));
    expect(acks).toEqual([['tx6', 0, true]]);
    // build/parse roundtrip
    expect(buildAckMessage('tx6', 0, true)).toBe('::SCP::ACK::tx6::0::ok');
    expect(parseMessage('::SCP::ACK::tx6::0::ok')).toMatchObject({ type: 'ACK', transferId: 'tx6', fileIndex: 0, ok: true });
    expect(parseMessage('::SCP::ACK::tx6::0::failed')).toMatchObject({ type: 'ACK', ok: false });
    // 累积确认（TCP 档滑窗）：nextSeq 随行
    expect(buildAckMessage('tx6', 0, true, 'SCP', 5)).toBe('::SCP::ACK::tx6::0::ok::5');
    expect(parseMessage('::SCP::ACK::tx6::0::ok::5')).toMatchObject({ type: 'ACK', ok: true, nextSeq: 5 });
    const gotNext: Array<number | undefined> = [];
    const w = new ScpReceiver({ onAckReceived: (_t, _f, _ok, nextSeq) => gotNext.push(nextSeq) });
    w.pushText('::SCP::ACK::tx6::0::ok::5');
    w.pushText('::SCP::ACK::tx6::0::ok');
    expect(gotNext).toEqual([5, undefined]);
    // 对端 ACK 上报
    const got: boolean[] = [];
    const sender = new ScpReceiver({ onAckReceived: (_t, _f, ok) => got.push(ok) });
    sender.pushText('::SCP::ACK::tx6::0::ok');
    expect(got).toEqual([true]);
    // CRC 败 → onAckSend failed
    const badAcks: boolean[] = [];
    const bad = new ScpReceiver({
      onFileFailed: () => {},
      onAckSend: (_t, _f, ok) => badAcks.push(ok),
    });
    bad.pushText(buildStartMessage('tx7', 0, 'a.bin', 1, 4, 'application/octet-stream'));
    bad.pushText(buildChunkMessage('tx7', 0, 0, 1, 4, Buffer.from([9, 9, 9, 9]).toString('base64')));
    bad.pushText(buildEndMessage('tx7', 0, crc32(Buffer.from([1, 2, 3, 4]))));
    expect(badAcks).toEqual([false]);
  });

  it('端到端（经剪贴板 + pollAsync + 帧 + receiver）', async () => {
    const clip = new MemoryClipboard();
    const tx = new ScpTransport({ clipboard: clip });
    const rx = new ScpTransport({ clipboard: clip });
    let completed: Uint8Array | null = null;
    const receiver = new ScpReceiver({ onFileComplete: (_f, data) => (completed = data) });
    rx.onFrame((f) => receiver.pushFrame(f));

    const total = 4;
    tx.sendStart('e2e', 0, 'song.mp3', total, fileBytes.length, 'audio/mpeg');
    await tx.tick();
    await rx.tick();
    for (let s = 0; s < total; s++) {
      tx.sendChunk('e2e', 0, s, total, fileBytes.slice(s * 4, (s + 1) * 4));
      await tx.tick();
      await rx.tick();
    }
    tx.sendEnd('e2e', 0, fileBytes);
    await tx.tick();
    await rx.tick();
    tx.sendDone('e2e', 1);
    await tx.tick();
    await rx.tick();

    expect(completed).not.toBeNull();
    expect(Array.from(completed!)).toEqual(Array.from(fileBytes));
  });

  it('ACK 闭环（同板双向广播）：接收方收齐自动回 ACK，发送方读到确认', async () => {
    const clip = new MemoryClipboard();
    const tx = new ScpTransport({ clipboard: clip });
    const rx = new ScpTransport({ clipboard: clip });
    const acks: boolean[] = [];
    const receiver = new ScpReceiver({
      onFileComplete: () => {},
      onAckSend: (t, f, ok) => rx.sendAck(t, f, ok),
    });
    const senderSide = new ScpReceiver({ onAckReceived: (_t, _f, ok) => acks.push(ok) });
    rx.onFrame((f) => receiver.pushFrame(f));
    tx.onFrame((f) => senderSide.pushFrame(f));

    tx.sendStart('ack', 0, 'a.bin', 1, 4, 'application/octet-stream');
    await tx.tick();
    await rx.tick();
    tx.sendChunk('ack', 0, 0, 1, new Uint8Array([5, 6, 7, 8]));
    await tx.tick();
    await rx.tick();
    tx.sendEnd('ack', 0, new Uint8Array([5, 6, 7, 8]));
    await tx.tick();
    await rx.tick();
    // 接收方回的 ACK 还在板上，发送方旁听一拍读到
    await tx.tick();
    expect(acks).toEqual([true]);
  });
});

describe('TransportRegistry × SCP（插件插槽第二证明件）', () => {
  it('SCP 经注册表登记与创建（与 wa-frame 系并存）', async () => {
    const { TransportRegistry } = await import('../src/registry.js');
    const reg = new TransportRegistry();
    const clip = new MemoryClipboard();
    reg.register('scp-clipboard', () => new ScpTransport({ clipboard: clip }));
    reg.register('waframe-alias', () => new ScpTransport({ clipboard: clip }));
    expect(reg.names()).toEqual(['scp-clipboard', 'waframe-alias']);
    const t = reg.create('scp-clipboard') as ScpTransport;
    expect(t.name).toBe('scp-clipboard');
    expect(isProtocolMessage(MAGIC_SCP + 'DONE::x::0')).toBe(true);
    expect(MAGIC_USCP).toBe('::USCP::');
  });
});
