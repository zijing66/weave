import { describe, it, expect } from 'vitest';
import { conversationHtml, htmlFileName } from '../conv-html';

const labels = { user: '我', assistant: '会话', plan: '计划' };
const at = '2026-10-22T04:00:00.000Z';

describe('conversationHtml', () => {
  it('单页骨架：DOCTYPE / 标题 / 样式内联，不引用任何外部资源', () => {
    const html = conversationHtml([{ role: 'assistant', at, text: '嗨' }], {
      title: '会话 A',
      labels,
      exportedAt: new Date(at),
    });
    expect(html.startsWith('<!doctype html>')).toBe(true);
    expect(html).toContain('<title>会话 A');
    expect(html).toContain('<style>');
    expect(html).not.toMatch(/<link\b/);
    expect(html).not.toMatch(/<script[^>]*src=/);
  });

  it('正文里的 HTML 一律转义（模型输出不能当标记用）', () => {
    const html = conversationHtml(
      [{ role: 'assistant', at, text: '<script>alert(1)</script> 与 <img onerror=x>' }],
      { title: 't', labels },
    );
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('&lt;img onerror=x&gt;');
  });

  it('markdown 块：标题 / 列表 / 代码 / 表格 / 真链接', () => {
    const text = [
      '## 标题',
      '',
      '- 甲',
      '- 乙',
      '',
      '```ts',
      'const a = 1;',
      '```',
      '',
      '| a | b |',
      '| --- | --- |',
      '| 1 | 2 |',
      '',
      '[文档](https://a.b/c)',
    ].join('\n');
    const html = conversationHtml([{ role: 'assistant', at, text }], { title: 't', labels });
    expect(html).toContain('<h2>标题</h2>');
    expect(html).toContain('<li>甲</li>');
    expect(html).toContain('<pre><code class="language-ts">const a = 1;</code></pre>');
    expect(html).toContain('<table><thead>');
    expect(html).toContain('<a href="https://a.b/c"');
  });

  it('有序列表不叠加手写序号，嵌套无序项保留子列表', () => {
    const text = ['1. **甲**', '   - 子项', '2. 乙'].join('\n');
    const html = conversationHtml([{ role: 'assistant', at, text }], { title: 't', labels });
    expect(html).toContain('<ol><li><strong>甲</strong><ul><li>子项</li></ul></li><li>乙</li></ol>');
    expect(html).not.toContain('li-mark">1.');
  });

  it('有序列表从非 1 起编号时带 start，且留足两位数序号的左缩进', () => {
    const html = conversationHtml([{ role: 'assistant', at, text: '3. 丙\n4. 丁' }], { title: 't', labels });
    expect(html).toContain('<ol start="3"><li>丙</li><li>丁</li></ol>');
    expect(html).toContain('.body ol { margin: 6px 0; padding-left: 3em; }');
  });

  it('javascript: 链接降成纯文本，不出 <a>', () => {
    const html = conversationHtml([{ role: 'assistant', at, text: '[点我](javascript:alert(1))' }], {
      title: 't',
      labels,
    });
    expect(html).not.toContain('href="javascript:');
  });

  it('自定义头原样插在 </head> 前；没给就不插', () => {
    const head = '<style>body{background:#000}</style><div id="mag"></div><script>1+1</script>';
    const withHead = conversationHtml([{ role: 'assistant', at, text: 'x' }], {
      title: 't',
      labels,
      head,
    });
    expect(withHead).toContain(head);
    expect(withHead.indexOf(head)).toBeLessThan(withHead.indexOf('</head>'));

    const without = conversationHtml([{ role: 'assistant', at, text: 'x' }], { title: 't', labels });
    expect(without).not.toContain('<script>');
  });

  it('markdown 图片：相对/绝对引用按 images 表内联，表格里也出图，点击放大脚本内联', () => {
    const text = [
      '| 图 | 说明 |',
      '| --- | --- |',
      '| ![表格图](docs/a.png) | 甲 |',
      '',
      '![段落图](D:/pics/b.png)',
      '',
      '![缺图](missing.png)',
    ].join('\n');
    const images = new Map([
      ['docs/a.png', 'data:image/png;base64,AAA'],
      ['D:/pics/b.png', 'data:image/jpeg;base64,BBB'],
    ]);
    const html = conversationHtml([{ role: 'assistant', at, text }], {
      title: 't',
      labels,
      images,
    });
    expect(html).toContain(
      '<td><img class="md-image" src="data:image/png;base64,AAA" alt="表格图" loading="lazy"></td>',
    );
    expect(html).toContain(
      '<p><img class="md-image" src="data:image/jpeg;base64,BBB" alt="段落图" loading="lazy"></p>',
    );
    expect(html).toContain('<span class="image-missing">[Image] 缺图</span>');
    expect(html).toContain('<script>');
    expect(html).toContain("t.tagName !== 'IMG'");
    expect(html).not.toMatch(/<script[^>]*src=/);
  });

  it('图片内联 data URL；取不到就给占位文本（不摆裂图），普通文件只列文件名', () => {
    const assets = new Map([['img1', 'data:image/png;base64,AAA']]);
    const html = conversationHtml(
      [
        {
          role: 'user',
          at,
          text: '看',
          attachments: [
            { id: 'img1', name: 'a.png', mediaType: 'image/png' },
            { id: 'img2', name: 'b.png', mediaType: 'image/png' },
            { id: 'doc1', name: 'r.pdf', mediaType: 'application/pdf' },
          ],
        },
      ],
      { title: 't', labels, assets },
    );
    expect(html).toContain('src="data:image/png;base64,AAA"');
    expect(html).toContain('alt="a.png"');
    expect(html).toContain('[Image #2] b.png');
    expect(html).toContain('[File] r.pdf');
  });

  it('mermaid：有 SVG 就内联，没有回落成代码块', () => {
    const text = '```mermaid\nflowchart LR\n A-->B\n```';
    const diagrams = new Map([['flowchart LR\n A-->B', '<svg id="x"></svg>']]);
    const withSvg = conversationHtml([{ role: 'assistant', at, text }], {
      title: 't',
      labels,
      diagrams,
    });
    expect(withSvg).toContain(
      '<figure class="diagram"><figcaption>mermaid</figcaption><div class="diagram-body"><svg id="x"></svg></div></figure>',
    );

    const without = conversationHtml([{ role: 'assistant', at, text }], { title: 't', labels });
    expect(without).toContain('<pre><code class="language-mermaid">');
  });

  // 渲染块：面板里是 iframe，导出页只能摆快照（调用方光栅化成 PNG data URL）
  describe('渲染块', () => {
    const REF = '\u{E200}visualize\u{E202}{"path":"D:/p/a.html"}\u{E201}';
    const PNG = 'data:image/png;base64,iVBORw0KGgo=';

    it('没给快照表：引用行剥掉（私有区字符在导出页是乱码），其余正文照常', () => {
      const html = conversationHtml([{ role: 'assistant', at, text: `看图\n\n${REF}\n\n完` }], {
        title: 't',
        labels,
      });
      expect(html).not.toContain('visualize');
      expect(html).not.toContain('\u{E200}');
      expect(html).toContain('<p>看图</p>');
      expect(html).toContain('<p>完</p>');
    });

    it('有快照：摆成带标题栏的块（标题 = fragment 路径，与 mermaid 块同款）', () => {
      const html = conversationHtml([{ role: 'assistant', at, text: `看图\n\n${REF}` }], {
        title: 't',
        labels,
        fragments: new Map([['D:/p/a.html', PNG]]),
      });
      expect(html).toContain(
        `<figure class="diagram"><figcaption>D:/p/a.html</figcaption><div class="diagram-body"><img src="${PNG}" alt=""></div></figure>`,
      );
    });

    it('表里没有 / 不是自家产出的 PNG data URL：退回占位文字，不放行进属性', () => {
      const text = `图\n\n${REF}`;
      const missing = conversationHtml([{ role: 'assistant', at, text }], { title: 't', labels, fragments: new Map() });
      expect(missing).toContain('<p class="image-missing">[visualization] D:/p/a.html</p>');
      const forged = conversationHtml([{ role: 'assistant', at, text }], {
        title: 't',
        labels,
        fragments: new Map([['D:/p/a.html', 'x" onerror="alert(1)']]),
      });
      expect(forged).toContain('<p class="image-missing">');
      expect(forged).not.toContain('onerror');
    });
  });

  it('压缩分隔不进导出；角色、计划 tag 保留', () => {
    const html = conversationHtml(
      [
        { role: 'compaction', at, text: '' },
        { role: 'user', at, text: '问' },
        { role: 'assistant', at, text: '答', plan: true },
      ],
      { title: 't', labels },
    );
    expect(html).not.toContain('compaction');
    expect(html).toContain('class="msg from-user"');
    expect(html).toContain('计划');
  });

  it('单条 = 只留正文：无文档头、无条目头与气泡壳', () => {
    const html = conversationHtml([{ role: 'assistant', at, text: '**答**' }], {
      title: '会话 A',
      labels,
    });
    expect(html).not.toContain('class="doc"');
    expect(html).not.toContain('<article');
    expect(html).not.toContain('<header>');
    expect(html).toContain('<div class="body"><p><strong>答</strong></p></div>');
  });
});

describe('htmlFileName', () => {
  it('<label>-<时间>.html，非法字符换掉（无 weave 前缀）', () => {
    expect(htmlFileName('会话/A', new Date(2026, 9, 22, 4, 5, 6))).toBe(
      '会话-A-20261022-040506.html',
    );
  });
});
