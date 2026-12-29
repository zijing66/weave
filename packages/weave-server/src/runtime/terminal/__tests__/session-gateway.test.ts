import { describe, expect, it } from 'vitest';
import { TerminalGateway } from '../session-gateway.js';
import { HeadlessTerminal } from '../../headless-terminal.js';
import type { RuntimeSupervisor } from '../../supervisor.js';
import type { TerminalAttachRequest } from '../../protocol.js';

/** 最小假 supervisor：只回答 replayAfter / listInstances / resize（Gateway 其余面不参与本测）。 */
function fakeSupervisor(
  entries: Array<{ kind: 'output' | 'resize'; sequence: number; data?: string; cols?: number; rows?: number }>,
  replayError?: Error,
  liveIds: string[] = ['wvi-test'],
) {
  const calls: number[] = [];
  const resizes: Array<{ cols: number; rows: number }> = [];
  let onEvent: ((frame: { type: string; instanceId: string; sequence: number; data: string }) => void) | null = null;
  const sup = {
    onEvent: (cb: typeof onEvent) => { onEvent = cb; },
    emit: (frame: { type: string; instanceId: string; sequence: number; data: string }) => onEvent?.(frame),
    listInstances: async () => liveIds.map((id) => ({ id, status: 'running' as const, lastSequence: 0 })),
    replayAfter: async (_id: string, after: number) => {
      calls.push(after);
      if (replayError) throw replayError;
      return entries;
    },
    resize: async (_id: string, cols: number, rows: number) => {
      resizes.push({ cols, rows });
    },
  };
  return { sup: sup as unknown as RuntimeSupervisor, calls, resizes, emit: sup.emit };
}

function attachOnce(gateway: TerminalGateway, req: Partial<TerminalAttachRequest> & { clientId: string }) {
  const frames: string[] = [];
  gateway.attach((text) => {
    frames.push(text);
    return true;
  }, {
    instanceId: 'wvi-test',
    mode: 'readonly',
    cols: 80,
    rows: 24,
    ...req,
  } as TerminalAttachRequest & { clientId: string });
  return frames;
}

describe('TerminalGateway attach 重放', () => {
  it('首次接入（无 lastSequence）从 0 重放 Host ring——黑屏根因的回归', async () => {
    const { sup, calls } = fakeSupervisor([{ kind: 'output', sequence: 7, data: 'Hello' }]);
    const gateway = new TerminalGateway(sup);
    const frames = attachOnce(gateway, { clientId: 'c1' });
    await new Promise((r) => setTimeout(r, 10));
    expect(frames.some((f) => f.includes('"type":"attached"'))).toBe(true);
    expect(calls).toEqual([0]);
    expect(frames.some((f) => f.includes('"type":"terminal.output"') && f.includes('"sequence":7'))).toBe(true);
  });

  it('旧 Host 不支持 replay 时明确标注协议不兼容，而不是普通输出缺口', async () => {
    const { sup } = fakeSupervisor([], new Error('unknown request type "instance.replay"'));
    const frames = attachOnce(new TerminalGateway(sup), { clientId: 'old-host' });
    await new Promise((r) => setTimeout(r, 10));
    expect(frames.some((f) => JSON.parse(f).reason === 'replay-unsupported')).toBe(true);
  });

  it('Host 真正不可达时不误称旧版协议', async () => {
    const { sup } = fakeSupervisor([], new Error('runtime host not connected'));
    const frames = attachOnce(new TerminalGateway(sup), { clientId: 'offline-host' });
    await new Promise((r) => setTimeout(r, 10));
    expect(frames.some((f) => JSON.parse(f).reason === 'replay-unsupported')).toBe(false);
  });

  it('daemon 短窗为空的重连仍向 Host 补拉', async () => {
    const { sup, calls } = fakeSupervisor([{ kind: 'output', sequence: 4, data: 'next' }]);
    const gateway = new TerminalGateway(sup);
    const frames = attachOnce(gateway, { clientId: 'c2', lastSequence: 3 });
    await new Promise((r) => setTimeout(r, 10));
    expect(calls).toEqual([3]);
    expect(frames.some((f) => f.includes('"sequence":4') && f.includes('next'))).toBe(true);
    expect(frames.filter((f) => f.includes('"type":"attached"'))).toHaveLength(1);
  });

  it('Host 重放完成前的实时输出排在历史后且不重复', async () => {
    let resolveReplay!: (value: Array<{ kind: 'output'; sequence: number; data: string }>) => void;
    let onEvent: ((frame: { type: string; instanceId: string; sequence: number; data: string }) => void) | null = null;
    const replay = new Promise<Array<{ kind: 'output'; sequence: number; data: string }>>((resolve) => {
      resolveReplay = resolve;
    });
    const sup = {
      onEvent: (cb: typeof onEvent) => { onEvent = cb; },
      listInstances: async () => [{ id: 'wvi-test', status: 'running' as const, lastSequence: 0 }],
      resize: async () => {},
      replayAfter: () => replay,
    } as unknown as RuntimeSupervisor;
    const gateway = new TerminalGateway(sup);
    gateway.start();
    const frames = attachOnce(gateway, { clientId: 'ordered' });
    onEvent?.({ type: 'terminal.output', instanceId: 'wvi-test', sequence: 2, data: 'live' });
    resolveReplay([{ kind: 'output', sequence: 1, data: 'history' }]);
    await new Promise((r) => setTimeout(r, 10));
    const output = frames.filter((f) => f.includes('"type":"terminal.output"'));
    expect(output.map((f) => JSON.parse(f).sequence)).toEqual([1, 2]);
  });
});

describe('TerminalGateway 实例终态（恢复向导的判据面）', () => {
  it('tailText 拼 ring 尾部原始输出（读屏判据的供给面）', async () => {
    const { sup, emit } = fakeSupervisor([]);
    const gateway = new TerminalGateway(sup);
    gateway.start();
    attachOnce(gateway, { clientId: 't1' });
    emit({ type: 'terminal.output', instanceId: 'wvi-test', sequence: 1, data: 'first\r\n' });
    emit({ type: 'terminal.output', instanceId: 'wvi-test', sequence: 2, data: 'second' });
    await new Promise((r) => setTimeout(r, 10));
    expect(gateway.tailText('wvi-test')).toBe('first\r\nsecond');
    expect(gateway.tailText('wvi-unknown')).toBeNull();
  });

  it('tailText 跳过 resize 帧只取 output', async () => {
    const { sup, emit } = fakeSupervisor([]);
    const gateway = new TerminalGateway(sup);
    gateway.start();
    emit({ type: 'terminal.resize', instanceId: 'wvi-test', sequence: 1, cols: 80, rows: 24 } as never);
    emit({ type: 'terminal.output', instanceId: 'wvi-test', sequence: 2, data: 'text' });
    await new Promise((r) => setTimeout(r, 10));
    expect(gateway.tailText('wvi-test')).toBe('text');
  });

  it('HeadlessTerminal.getPaneText 剥 ANSI、CR 归一（外部 capture-pane 同口径）', async () => {
    const { sup, emit } = fakeSupervisor([]);
    const gateway = new TerminalGateway(sup);
    gateway.start();
    const term = new HeadlessTerminal(sup as never, { get: () => null } as never, gateway);
    emit({ type: 'terminal.output', instanceId: 'wvi-test', sequence: 1, data: '❯ \x1b[32mok\x1b[0m\r\n· done' });
    await new Promise((r) => setTimeout(r, 10));
    expect(await term.getPaneText('wvi-test')).toBe('❯ ok\n· done');
  });

  it('ring 空（daemon 刚重启/无输出）→ getPaneText null，判据侧不动作', async () => {
    const { sup } = fakeSupervisor([]);
    const gateway = new TerminalGateway(sup);
    const term = new HeadlessTerminal(sup as never, { get: () => null } as never, gateway);
    expect(await term.getPaneText('wvi-test')).toBeNull();
  });

  it('HeadlessTerminal.sendText 包 bracketed paste 再补 CR（裸 stdin 无终端代包）', async () => {
    const written: string[] = [];
    const sup = { sendStdin: async (_id: string, data: string) => { written.push(data); } };
    const term = new HeadlessTerminal(sup as never, { get: () => null } as never);
    await term.sendText('wvi-test', '看这张图\nD:\\x\\image-1.png');
    // 小文本一枪进（分块只在超 512 字节时展开）；paste 标记独立成枪。
    // 无 gateway（回显自验不可用）→ 超窗后按旧口径盲发 CR。
    expect(written).toEqual(['\x1b[200~', '看这张图\nD:\\x\\image-1.png', '\x1b[201~', '\r']);
    // 空正文仍只补提交键
    written.length = 0;
    await term.sendText('wvi-test', '');
    expect(written).toEqual(['\r']);
  });

  it('sendText 回显自验：宿主回显正文尾后才发 CR（根治 CR 被吞，2026-11-29 实测）', async () => {
    const written: string[] = [];
    const sup = { sendStdin: async (_id: string, data: string) => { written.push(data); } };
    const { sup: fakeSup, emit } = fakeSupervisor([]);
    const gateway = new TerminalGateway(fakeSup as never);
    gateway.start();
    // 回显延迟落一拍：CR 必须等它
    setTimeout(() => emit({ type: 'terminal.output', instanceId: 'wvi-test', sequence: 1, data: '❯ 正文结尾片段\r\n' }), 120);
    const term = new HeadlessTerminal(sup as never, { get: () => null } as never, gateway);
    const body = '开头……正文结尾片段';
    const t0 = Date.now();
    await term.sendText('wvi-test', body);
    expect(written.indexOf('\r')).toBeGreaterThan(written.indexOf('\x1b[201~'));
    expect(Date.now() - t0).toBeGreaterThanOrEqual(100); // 等到了回显，不是盲发
  });
  it('sendText 超长分块：512 字节/块（UTF-8 边界切，不劈中文），块间让拍；ConPTY 截头回归（2026-11-25 实测）', async () => {
    const written: string[] = [];
    const sup = { sendStdin: async (_id: string, data: string) => { written.push(data); } };
    const term = new HeadlessTerminal(sup as never, { get: () => null } as never);
    const body = '长'.repeat(400); // 400×3 = 1200 字节 → 3 块
    await term.sendText('wvi-test', body);
    const chunks = written.filter((d) => d !== '\x1b[200~' && d !== '\x1b[201~' && d !== '\r');
    expect(chunks.join('')).toBe(body);
    expect(chunks.length).toBe(3);
    for (const c of chunks) expect(Buffer.byteLength(c, 'utf8')).toBeLessThanOrEqual(512);
  });
  it('HeadlessTerminal.pasteImages alt+v 未出占位 → Ctrl+U 清输入并回落 bracketed paste 路径行', async () => {
    let screen = '❯ ';
    const written: string[] = [];
    const sup = {
      sendStdin: async (_id: string, data: string) => {
        written.push(data);
        if (data === '\x1bv') screen = '❯ D:\\up\\aa.png';
        else if (data === '\x15') screen = '❯ ';
        else if (data === 'D:\\up\\aa.png\n') screen = '❯ [Image #1]';
      },
    };
    const gateway = { tailText: () => screen } as never;
    const term = new HeadlessTerminal(sup as never, { get: () => null } as never, gateway, () => {}, 10);
    await term.pasteImages('wvi-test', [{ path: 'D:\\up\\aa.png', mediaType: 'image/png', name: 'aa.png' }], '');
    expect(written).toContain('\x15');
    expect(written.join('|')).toContain('\x1b[200~|D:\\up\\aa.png\n|\x1b[201~|\r');
  });

  it('HeadlessTerminal.pasteImages alt+v 正常出占位 → 只贴正文，不回落路径行', async () => {
    let screen = '❯ ';
    const written: string[] = [];
    const sup = {
      sendStdin: async (_id: string, data: string) => {
        written.push(data);
        if (data === '\x1bv') screen = '❯ [Image #1]';
        else if (data === '看图') screen = '❯ [Image #1]看图';
      },
    };
    const gateway = { tailText: () => screen } as never;
    const term = new HeadlessTerminal(sup as never, { get: () => null } as never, gateway, () => {}, 10);
    await term.pasteImages('wvi-test', [{ path: 'D:\\up\\aa.png', mediaType: 'image/png', name: 'aa.png' }], '看图');
    expect(written).not.toContain('\x15');
    expect(written).toEqual(['\x1bv', '\x1b[200~', '看图', '\x1b[201~', '\r']);
  });

  it('attach 时 Host 已不报该实例 → 回致命 error，不装「已连接」', async () => {
    const { sup } = fakeSupervisor([], undefined, []);
    const frames = attachOnce(new TerminalGateway(sup), { clientId: 'late' });
    await new Promise((r) => setTimeout(r, 10));
    const fatal = frames.map((f) => JSON.parse(f) as { type: string; fatal?: boolean; error?: string }).find((f) => f.type === 'error');
    expect(fatal?.fatal).toBe(true);
    expect(fatal?.error).toBe('instance not found');
    expect(frames.some((f) => f.includes('"type":"attached"'))).toBe(false);
  });

  it('attach 几何对齐：视口 ≠ PTY 现状即代为 resize（双光标根因 A 的回归）', async () => {
    const { sup, resizes, emit } = fakeSupervisor([]);
    const gateway = new TerminalGateway(sup);
    gateway.start();
    // Host 报过 resize 120×30 → 状态记账
    emit({ type: 'terminal.resize', instanceId: 'wvi-test', sequence: 1, cols: 120, rows: 30 } as never);
    // 客户端视口 120×30：一致，不 resize
    attachOnce(gateway, { clientId: 'aligned', cols: 120, rows: 30 });
    await new Promise((r) => setTimeout(r, 10));
    expect(resizes).toEqual([]);
    // 客户端视口 80×24：与 PTY 不一致 → 网关代为对齐
    attachOnce(gateway, { clientId: 'misaligned', cols: 80, rows: 24 });
    await new Promise((r) => setTimeout(r, 10));
    expect(resizes).toEqual([{ cols: 80, rows: 24 }]);
  });

  it('instance.exited 广播到客户端（前端转终态停重连）', async () => {
    const { sup, emit } = fakeSupervisor([]);
    const gateway = new TerminalGateway(sup);
    gateway.start();
    const frames = attachOnce(gateway, { clientId: 'c9' });
    await new Promise((r) => setTimeout(r, 10));
    emit({ type: 'instance.exited', instanceId: 'wvi-test', sequence: 0, data: '' } as never);
    expect(frames.some((f) => f.includes('"type":"instance.exited"'))).toBe(true);
  });
});
