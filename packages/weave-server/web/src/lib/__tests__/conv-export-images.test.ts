import { afterEach, describe, expect, it, vi } from 'vitest';
import { collectMarkdownImages } from '../conv-export-images';

describe('collectMarkdownImages', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('相对路径按文档目录解析、带 artifact 允许邻图，绝对路径原样请求；非图片/失败跳过', async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        calls.push(url);
        if (url.includes('missing')) return new Response('nope', { status: 404 });
        if (url.includes('not-image')) {
          return new Response('plain', { status: 200, headers: { 'content-type': 'text/plain' } });
        }
        return new Response(new Uint8Array([1, 2, 3]), {
          status: 200,
          headers: { 'content-type': 'image/png' },
        });
      }),
    );
    const images = await collectMarkdownImages({
      sessionId: 's1',
      docPath: 'D:/repo/docs/note.md',
      artifactId: 'art1',
      sources: [
        './img/a.png',
        'D:/repo/pics/b.png',
        'missing.png',
        'not-image.png',
        'https://example.com/x.png',
        'data:image/png;base64,AAA',
      ],
    });
    expect(images.get('./img/a.png')).toBe('data:image/png;base64,AQID');
    expect(images.get('D:/repo/pics/b.png')).toBe('data:image/png;base64,AQID');
    expect(images.get('data:image/png;base64,AAA')).toBe('data:image/png;base64,AAA');
    expect(images.has('missing.png')).toBe(false);
    expect(images.has('not-image.png')).toBe(false);
    expect(calls[0]).toContain('path=D%3A%2Frepo%2Fdocs%2Fimg%2Fa.png');
    expect(calls[0]).toContain('artifact=art1');
    expect(calls[1]).toContain('path=D%3A%2Frepo%2Fpics%2Fb.png');
    expect(calls.some((u) => u === 'https://example.com/x.png')).toBe(true);
  });
});
