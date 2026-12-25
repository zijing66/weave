import { describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { listMcpTools, readMcpResource, readMcpResourceBytes, callMcpTool } from './client.js';
import { widgetMetaOf } from './widget-meta.js';

/** 夹具 server（零依赖 stdio MCP）：tools/list 带 widget 声明 + resources/read + echo。 */
const FIXTURE = join(fileURLToPath(new URL('.', import.meta.url)), '..', '__tests__', 'fixtures', 'widget-mcp-server.cjs');
const stdioCfg = { command: process.execPath, args: [FIXTURE] } as const;

describe('daemon MCP client（真子进程全链）', () => {
  it('listMcpTools 拿到 _meta 并解析出 widget 声明', async () => {
    const tools = await listMcpTools('widget-test', { command: stdioCfg.command, args: [...stdioCfg.args] });
    expect(tools.map((t) => t.name)).toEqual(['echo']);
    expect(widgetMetaOf(tools[0]!.meta)).toEqual({
      resourceUri: 'ui://test/panel.html',
      visibility: ['model', 'app'],
      displayMode: null,
    });
  });

  it('readMcpResource 拉 widget HTML', async () => {
    const html = await readMcpResource('widget-test', { command: stdioCfg.command, args: [...stdioCfg.args] }, 'ui://test/panel.html');
    expect(html).toContain('widget panel');
  });

  it('callMcpTool 回显入参', async () => {
    const res = await callMcpTool('widget-test', { command: stdioCfg.command, args: [...stdioCfg.args] }, 'echo', { hello: 1 });
    expect(JSON.stringify(res)).toContain('echoed');
    expect(JSON.stringify(res)).toContain('hello');
  });

  it('未知资源抛错（McpClientError 语义）', async () => {
    await expect(
      readMcpResource('widget-test', { command: stdioCfg.command, args: [...stdioCfg.args] }, 'ui://test/nope.html'),
    ).rejects.toThrow(/resource/i);
  });

  it('拒绝非 HTML MIME 的 ui 资源', async () => {
    await expect(
      readMcpResource('widget-test', { command: stdioCfg.command, args: [...stdioCfg.args] }, 'ui://test/image.png'),
    ).rejects.toThrow(/HTML/i);
  });

  it('readMcpResourceBytes 读取任意资源（供 ui/download-file 的 resource_link）', async () => {
    const res = await readMcpResourceBytes(
      'widget-test',
      { command: stdioCfg.command, args: [...stdioCfg.args] },
      'ui://test/data.json',
    );
    expect(res.mimeType).toBe('application/json');
    expect(res.data.toString('utf8')).toBe('{"a":1}');
  });
});
