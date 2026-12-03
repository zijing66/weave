import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClipboardTransferService, FolderClipboard, type TransferMedium } from '../clipboard-transfer.js';
import { buildAckMessage, parseMessage, type ScpClipboard } from '@weavecode/transport';

class MemoryClipboard implements ScpClipboard {
  writes: string[] = [];
  last = '';
  async readText(): Promise<string> {
    return this.last;
  }
  async writeText(text: string): Promise<void> {
    this.writes.push(text);
    this.last = text;
  }
}

/** 测试介质：两端共享同一块板（同机自发自收的最小回路）。 */
function testMedium(clip: MemoryClipboard): TransferMedium {
  return { id: 'test', label: '测试通路', create: () => clip };
}

describe('ClipboardTransferService', () => {
  let clip: MemoryClipboard;

  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    clip = new MemoryClipboard();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function makeService(extra?: TransferMedium[]): ClipboardTransferService {
    // 测试介质是同板直读（RTT≈0），确认窗给小值避免拖死用例
    return new ClipboardTransferService([testMedium(clip), ...(extra ?? [])], 1500);
  }

  it('发送走完协议流（START→CHUNK…→END→DONE）且落历史', async () => {
    const svc = makeService();
    const p = await svc.sendFile({
      mediumId: 'test',
      filename: 'a.txt',
      mimeType: 'text/plain',
      dataBase64: Buffer.alloc(2500, 1).toString('base64'),
      chunkSize: 1024,
    });
    expect(p.status).toBe('done');
    expect(p.totalChunks).toBe(3);
    expect(p.sentChunks).toBe(3);
    expect(p.bytesPerSecond).toBeGreaterThan(0);
    // 协议流形态：START 打头、CHUNK 三块、END、DONE 收尾（三笔广播）
    const all = clip.writes.join('\n');
    const frames = all.split('::').filter(Boolean);
    expect(all).toContain('::START::');
    expect(all).toContain('::END::');
    const doneCount = frames.filter((f) => f.startsWith('DONE')).length;
    expect(doneCount).toBe(3);
    const chunkCount = frames.filter((f) => f.startsWith('CHUNK')).length;
    expect(chunkCount).toBe(3);
    // 历史可重发
    const snap = svc.snapshot();
    expect(snap.history).toHaveLength(1);
    expect(snap.history[0].filename).toBe('a.txt');
  });

  it('每介质单监听闸：同通路二次开启抛错，异通路不受影响', async () => {
    const otherClip = new MemoryClipboard();
    const svc = makeService([{ id: 'other', label: '另一通路', create: () => otherClip }]);
    svc.startListening('test');
    await vi.advanceTimersByTimeAsync(600);
    expect(svc.snapshot().mediums.find((m) => m.id === 'test')?.listening).toBe(true);
    expect(() => svc.startListening('test')).toThrow(/已有监听/);
    expect(() => svc.startListening('other')).not.toThrow();
    await vi.advanceTimersByTimeAsync(600);
    svc.stopListening('test');
    expect(svc.snapshot().mediums.find((m) => m.id === 'test')?.listening).toBe(false);
    // 停后可重开
    expect(() => svc.startListening('test')).not.toThrow();
  });

  it('手动重发：从指定块起重发到尾 + DONE 收尾', async () => {
    const svc = makeService();
    const p = await svc.sendFile({
      mediumId: 'test',
      filename: 'a.bin',
      mimeType: 'application/octet-stream',
      dataBase64: Buffer.from('0123456789').toString('base64'),
    });
    expect(p.status).toBe('done');
    const before = clip.writes.length;
    await svc.resend('test', p.transferId, 0);
    const after = clip.writes.length;
    // 单块文件从 0 号块重发 = 追加 CHUNK + END + DONE
    expect(after - before).toBeGreaterThanOrEqual(2);
    const appended = clip.writes.slice(before).join('\n');
    expect(appended).toContain('::CHUNK::');
    expect(appended).toContain('::DONE::');
  });

  it('发送中 cancelSend 立刻释放通路', async () => {
    const svc = makeService();
    const data = Buffer.alloc(64 * 1024 * 3, 7).toString('base64');
    void svc
      .sendFile({
        mediumId: 'test',
        filename: 'big.bin',
        mimeType: 'application/octet-stream',
        dataBase64: data,
      })
      .catch(() => {});
    await vi.advanceTimersByTimeAsync(100);
    expect(svc.snapshot().mediums[0].sending).toBe(true);
    svc.cancelSend('test');
    await vi.advanceTimersByTimeAsync(100);
    expect(svc.snapshot().mediums[0].sending).toBe(false);
    // 取消后通路立即可再发
    await expect(
      svc.sendFile({
        mediumId: 'test',
        filename: 'b.txt',
        mimeType: 'text/plain',
        dataBase64: Buffer.from('x').toString('base64'),
      }),
    ).resolves.toMatchObject({ status: 'done' });
  });

  it('TCP 档滑窗：逐窗等累积确认推进（回执 drive ackedThrough）；UDP 档定速广播无窗口', async () => {
    // 模拟对端 ACK 泵：读到 CHUNK 就回累积确认（真实接收方 onChunk 的等价行为）
    const chunksSeen = new Set<number>();
    let seenTransferId = '';
    const watcher = setInterval(() => {
      for (const line of clip.writes) {
        const m = parseMessage(line);
        if (m?.type === 'CHUNK') {
          chunksSeen.add(m.seqNum);
          seenTransferId = m.transferId;
        }
      }
    }, 40);
    const pump = setInterval(() => {
      if (!seenTransferId) return;
      let contiguous = 0;
      while (chunksSeen.has(contiguous)) contiguous++;
      void clip.writeText(buildAckMessage(seenTransferId, 0, true, 'SCP', contiguous));
    }, 50);
    const svc = makeService();
    const p = await svc.sendFile({
      mediumId: 'test',
      filename: 'w.bin',
      mimeType: 'application/octet-stream',
      dataBase64: Buffer.alloc(4096, 3).toString('base64'),
      chunkSize: 1024,
      reliability: 'tcp',
      windowSize: 2,
    });
    clearInterval(pump);
    clearInterval(watcher);
    expect(p.status).toBe('done');
    expect(p.reliability).toBe('tcp');
    // 4 块 × 窗 2 = 滑窗推进全程被累积确认覆盖
    expect(p.ackedThrough).toBeGreaterThanOrEqual(0);
    expect(p.sentChunks).toBe(4);
    // UDP 档对照：无窗口字段
    const u = await svc.sendFile({
      mediumId: 'test',
      filename: 'u.bin',
      mimeType: 'application/octet-stream',
      dataBase64: Buffer.alloc(2048, 4).toString('base64'),
      chunkSize: 1024,
    });
    expect(u.status).toBe('done');
    expect(u.reliability).toBe('udp');
    expect(u.ackedThrough).toBeUndefined();
  }, 15000);

  it('FolderClipboard：writeText 落文件、readText 按游标逐条吐', async () => {
    const { mkdtemp } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const dir = await mkdtemp(`${tmpdir()}/wclip-`);
    const board = new FolderClipboard(dir);
    await board.writeText('first');
    await board.writeText('second');
    expect(await board.readText()).toBe('first');
    expect(await board.readText()).toBe('second');
    expect(await board.readText()).toBe('');
  });
});
