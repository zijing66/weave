import { describe, expect, it } from 'vitest';
import { parseMcpJsonDraft } from '../mcp-json';

describe('parseMcpJsonDraft', () => {
  it('空文本不算错误', () => {
    expect(parseMcpJsonDraft('', 'x')).toEqual({ batch: false, entries: [], errors: [] });
  });

  it('单条 stdio / HTTP 配置识别名称与类型', () => {
    const stdio = parseMcpJsonDraft(JSON.stringify({ command: 'npx', args: ['-y', 'x'] }), 'demo');
    expect(stdio.errors).toEqual([]);
    expect(stdio.batch).toBe(false);
    expect(stdio.entries).toEqual([
      {
        name: 'demo',
        config: { command: 'npx', args: ['-y', 'x'] },
        kind: 'stdio',
        summary: 'npx -y x',
      },
    ]);
    const http = parseMcpJsonDraft(JSON.stringify({ url: 'https://example.test/mcp', type: 'http' }), 'web');
    expect(http.entries[0]).toMatchObject({ kind: 'http', summary: 'https://example.test/mcp' });
  });

  it('mcpServers 信封批量解析；单条缺名称报错', () => {
    const batch = parseMcpJsonDraft(
      JSON.stringify({ mcpServers: { a: { command: 'npx' }, b: { url: 'https://x' } } }),
      '',
    );
    expect(batch.batch).toBe(true);
    expect(batch.errors).toEqual([]);
    expect(batch.entries.map((e) => [e.name, e.kind])).toEqual([
      ['a', 'stdio'],
      ['b', 'http'],
    ]);
    const noName = parseMcpJsonDraft(JSON.stringify({ command: 'npx' }), '');
    expect(noName.errors).toContain('请填写名称');
    expect(noName.entries).toEqual([]);
  });

  it('语法 / 结构 / 字段错误都进 errors，批量坏项不挡其他预览但整体不可提交', () => {
    expect(parseMcpJsonDraft('{oops', 'x').errors[0]).toContain('JSON 语法错误');
    expect(parseMcpJsonDraft('[]', 'x').errors).toContain('顶层必须是 JSON 对象');
    expect(parseMcpJsonDraft(JSON.stringify({ command: 'x', url: 'https://x' }), 'x').errors[0]).toContain(
      '只能填 command 或 url 之一',
    );
    const mixed = parseMcpJsonDraft(
      JSON.stringify({ mcpServers: { ok: { command: 'npx' }, bad: { command: 'x', args: [1] } } }),
      '',
    );
    expect(mixed.entries.map((e) => e.name)).toEqual(['ok']);
    expect(mixed.errors[0]).toContain('mcpServers.bad.args');
  });
});
