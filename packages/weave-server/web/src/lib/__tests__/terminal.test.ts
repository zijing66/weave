import { describe, expect, it } from 'vitest';
import { keepScrolledOff } from '../terminal';

const E = '\x1b';
const range = (from: number, to: number): string[] => Array.from({ length: to - from }, (_, i) => `L${from + i} line`);

/** ConPTY 整屏重绘帧的形状：同步更新包着，从首行起每行「擦到行尾 + 换行」，末行不换行。 */
const frame = (rows: string[]): string =>
  `${E}[?2026h${E}[?2026l${E}[H` + rows.map((r) => `${E}[m${E}[38;2;1;2;3m${r}${E}[m${E}[K\r\n`).join('').slice(0, -2) + `${E}[120C`;

const view = (archived: string[], screen: string[]) => ({ archived, screen });

describe('keepScrolledOff', () => {
  it('普通输出（自然滚动）原样写入', () => {
    const data = 'L1\r\nL2\r\nL3\r\n';
    expect(keepScrolledOff(data, () => view([], range(0, 10)))).toBe(data);
  });

  it('整屏重绘但首行没变：不动（各行内容相同时同样按没上移处理）', () => {
    const screen = Array.from({ length: 6 }, () => 'same');
    const data = frame(screen);
    expect(keepScrolledOff(data, () => view([], screen))).toBe(data);
  });

  it('整屏内容上移 k 行：先在屏底补 k 个换行再写帧', () => {
    const screen = range(10, 16);
    const data = frame(range(13, 19));
    expect(keepScrolledOff(data, () => view([], screen))).toBe(`${E}[6;1H\n\n\n` + data);
  });

  it('离开的行已在回滚缓冲末尾（屏高涨落又折回去）：不重复归档', () => {
    const screen = range(13, 19);
    const data = frame(range(14, 20));
    expect(keepScrolledOff(data, () => view(['x', 'L13 line'], screen))).toBe(data);
  });

  it('新屏首行是空行或内容无关：不动', () => {
    const screen = range(10, 16);
    expect(keepScrolledOff(frame(['', 'L11 line', 'L12 line', 'a', 'b', 'c']), () => view([], screen))).toBe(
      frame(['', 'L11 line', 'L12 line', 'a', 'b', 'c']),
    );
    const fresh = frame(range(100, 106));
    expect(keepScrolledOff(fresh, () => view([], screen))).toBe(fresh);
  });

  it('批次开头是被切断的半帧：按批次里后面那个完整帧算', () => {
    const screen = range(10, 16);
    const cut = 'tail of a frame\r\nL9 line\r\n';
    const data = cut + frame(range(12, 18));
    expect(keepScrolledOff(data, () => view([], screen))).toBe(`${E}[6;1H\n\n` + data);
  });

  it('帧前面带窗口标题等控制序列不影响识别', () => {
    const screen = range(10, 16);
    const data = `${E}]0;◐ Claude Code\x07` + frame(range(11, 17));
    const out = keepScrolledOff(data, () => view([], screen));
    expect(out.startsWith(`${E}[6;1H\n`)).toBe(true);
  });
});
