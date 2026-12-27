import { describe, expect, it } from 'vitest';
import { resolveDocRelative } from '../markdown-path';

describe('resolveDocRelative', () => {
  it('按文档所在目录解析相对图片/链接', () => {
    expect(resolveDocRelative('docs/guide/a.md', '../img/b.png')).toEqual({
      path: 'docs/img/b.png',
      query: '',
      hash: '',
    });
    expect(resolveDocRelative('docs/a.md', 'b.md#sec')).toEqual({ path: 'docs/b.md', query: '', hash: '#sec' });
    expect(resolveDocRelative('docs/a.md', 'b.md?x=1')).toEqual({ path: 'docs/b.md', query: '?x=1', hash: '' });
    expect(resolveDocRelative('docs/a.md', './b%20c.png')).toEqual({ path: 'docs/b c.png', query: '', hash: '' });
  });

  it('外链、锚点、协议相对与逃出项目根的路径不重写', () => {
    expect(resolveDocRelative('docs/a.md', 'https://x/y.png')).toBeNull();
    expect(resolveDocRelative('docs/a.md', 'data:image/png;base64,xx')).toBeNull();
    expect(resolveDocRelative('docs/a.md', '#heading')).toBeNull();
    expect(resolveDocRelative('docs/a.md', '//cdn/x.png')).toBeNull();
    expect(resolveDocRelative('a.md', '../secret.txt')).toBeNull();
    expect(resolveDocRelative('docs/a.md', '/root.png')).toEqual({ path: 'root.png', query: '', hash: '' });
  });

  it('absolute 模式保留绝对路径与盘符，用于会话路径定基', () => {
    expect(resolveDocRelative('C:/proj/docs/a.md', '../img.png', { root: 'absolute' })?.path).toBe('C:/proj/img.png');
    expect(resolveDocRelative('~/notes/a.md', 'img.png', { root: 'absolute' })?.path).toBe('~/notes/img.png');
    expect(resolveDocRelative('docs/a.md', '../img.png', { root: 'absolute' })?.path).toBe('img.png');
    expect(resolveDocRelative('docs/a.md', '/tmp/img.png', { root: 'absolute' })?.path).toBe('/tmp/img.png');
  });
});
