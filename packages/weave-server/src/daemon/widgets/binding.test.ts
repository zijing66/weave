import { describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { widgetCacheFileOf, widgetHtmlOf, resolveBindings, normalizedToolName } from './binding.js';
import type { WidgetCallRow, WidgetRef } from '@weavecode/harness';

const FIXTURE = fileURLToPath(new URL('../__tests__/fixtures/widget-mcp-server.cjs', import.meta.url));

function tmpDataRoot(): string {
  return mkdtempSync(join(tmpdir(), 'widgets-binding-'));
}

describe('widgetCacheFileOf', () => {
  it('sha256 hex + .html，同 uri 稳定、异 uri 不同', () => {
    expect(widgetCacheFileOf('ui://a/b.html')).toMatch(/^[0-9a-f]{64}\.html$/);
    expect(widgetCacheFileOf('ui://a/b.html')).toBe(widgetCacheFileOf('ui://a/b.html'));
    expect(widgetCacheFileOf('ui://a/b.html')).not.toBe(widgetCacheFileOf('ui://a/c.html'));
  });
});

describe('widgetHtmlOf', () => {
  it('首次拉取落盘、命中缓存不再连（client 故障也交旧缓存）', async () => {
    process.env.WEAVE_DATA_DIR = tmpDataRoot();
    const uri = 'ui://test/panel.html';
    const cfg = { command: 'node', args: ['missing-server.cjs'] };
    const html = `<html>widget ${Date.now()}</html>`;
    // 第一次：真连（会失败）→ null
    const first = await widgetHtmlOf(uri, cfg, 'broken-server');
    expect(first).toBeNull();
    // 手工落一份缓存（模拟此前拉到过）
    const { getWidgetsCacheDir } = await import('../../db/paths.js');
    mkdirSync(getWidgetsCacheDir(), { recursive: true });
    const file = join(getWidgetsCacheDir(), widgetCacheFileOf(uri));
    writeFileSync(file, html, 'utf8');
    // TTL 内直取缓存，client 挂了也无所谓
    const got = await widgetHtmlOf(uri, cfg, 'broken-server');
    expect(got?.html).toBe(html);
    expect(typeof got?.mtimeMs).toBe('number');
    // TTL 过期（mtime 改旧）→ 重连失败 → 回落旧缓存
    const old = new Date(Date.now() - 10 * 60 * 1000);
    utimesSync(file, old, old);
    const stale = await widgetHtmlOf(uri, cfg, 'broken-server');
    expect(stale?.html).toBe(html);
  });
});

describe('normalizedToolName', () => {
  it('点号等非工具名安全字符折成下划线（Claude 转录 ↔ server 工具名）', () => {
    expect(normalizedToolName('serial.status.read')).toBe('serial_status_read');
    expect(normalizedToolName('serial_status_read')).toBe('serial_status_read');
    expect(normalizedToolName('a:b/c')).toBe('a_b_c');
  });
});

describe('resolveBindings', () => {
  it('载体自带 widget 直用，缺位走配置查（无配置 → null），逐调用独立', async () => {
    process.env.WEAVE_DATA_DIR = tmpDataRoot();
    const call = (over: Partial<WidgetCallRow>): WidgetCallRow => ({
      callId: 'c1',
      at: null,
      toolKey: 'srv/tool',
      server: 'srv',
      tool: 'tool',
      input: {},
      status: null,
      output: null,
      widget: null,
      ...over,
    });
    const builtIn: WidgetRef = { resourceUri: 'ui://x/y.html', visibility: ['model'], displayMode: 'inline' };
    const rows = await resolveBindings(
      [call({ callId: 'a', widget: builtIn }), call({ callId: 'b', server: 'nope' })],
      'claude',
      join(tmpDataRoot(), 'project'),
    );
    expect(rows[0]?.widget).toEqual(builtIn);
    expect(rows[1]?.widget).toBeNull();
  });

  it('标准绑定：结果无 widget 证据时按 tools/list 的工具定义资源声明出绑定', async () => {
    process.env.WEAVE_DATA_DIR = tmpDataRoot();
    const projectPath = tmpDataRoot();
    writeFileSync(
      join(projectPath, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          'widget-bind-test': { command: process.execPath, args: [FIXTURE] },
        },
      }),
    );
    const rows = await resolveBindings(
      [
        {
          callId: 'decl-1',
          at: null,
          toolKey: 'widget-bind-test/echo',
          server: 'widget-bind-test',
          tool: 'echo',
          input: {},
          status: 'ok',
          output: null,
          widget: null,
        },
      ],
      'claude',
      projectPath,
    );
    expect(rows[0]?.widget).toMatchObject({
      resourceUri: 'ui://test/panel.html',
      visibility: ['model', 'app'],
      displayMode: null,
    });
  });
});
