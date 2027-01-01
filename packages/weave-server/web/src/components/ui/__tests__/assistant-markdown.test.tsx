import { describe, expect, it } from 'vitest';
import { renderToString } from 'react-dom/server';
import { AssistantMarkdown } from '../assistant-markdown';

describe('AssistantMarkdown', () => {
  it('无 resolve 时图片走默认 img，不注入 undefined 组件', () => {
    expect(() => renderToString(<AssistantMarkdown text="![图](/a.png)" />)).not.toThrow();
    const html = renderToString(<AssistantMarkdown text="![图](/a.png)" />);
    expect(html).toContain('<img');
    expect(html).toContain('src="/a.png"');
  });

  it('提供 resolve.image 时按解析结果改写 src', () => {
    const html = renderToString(
      <AssistantMarkdown
        text="![图](/a.png)"
        resolve={{ image: (src) => `/api/doc?p=${encodeURIComponent(src)}` }}
      />,
    );
    expect(html).toContain('src="/api/doc?p=%2Fa.png"');
  });

  it('两位数有序列表留足左缩进，序号不溢出裁切', () => {
    const text = Array.from({ length: 12 }, (_, i) => `${i + 1}. 条目`).join('\n');
    const html = renderToString(<AssistantMarkdown text={text} />);
    expect(html).toContain('<ol>');
    expect(html).toContain('pl-9');
  });
});
