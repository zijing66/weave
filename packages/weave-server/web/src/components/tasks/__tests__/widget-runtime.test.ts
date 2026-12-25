import { describe, expect, it } from 'vitest';
import {
  clampWidgetInlineHeight,
  materializeWidget,
  mcpAppsInitializeResult,
  widgetConnectDomainsOf,
  widgetMessageContentOf,
  widgetToolResultNotifyParams,
} from '@/lib/widget-runtime';

const opts = {
  theme: 'dark' as const,
  vars: { '--w-neutral-950': '23 23 23' },
};

describe('materializeWidget', () => {
  it('产出完整文档：只加 CSP meta + 主题别名，不注入旧兼容桥', () => {
    const doc = materializeWidget('<b>hi</b>', opts);
    expect(doc).toContain('<!doctype html>');
    expect(doc).toContain('Content-Security-Policy');
    expect(doc).toContain('--background: rgb(23 23 23)');
    expect(doc).not.toContain('window.openai');
    expect(doc).not.toContain('weaveWidget');
    expect(doc).not.toContain('widget-ready');
    expect(doc).not.toContain('widget-resize');
    expect(doc).not.toContain('__WEAVE_WIDGET_BOOT');
    expect(doc).toContain('<b>hi</b>');
  });

  it('主题 light 时注入 light 别名值', () => {
    const doc = materializeWidget('x', { ...opts, theme: 'light', vars: { '--w-neutral-50': '250 250 250' } });
    expect(doc).toContain('color-scheme: light');
    expect(doc).toContain('--background: rgb(250 250 250)');
  });

  it('connectDomains 并入 CSP connect-src，注入字符过滤', () => {
    const domains = widgetConnectDomainsOf(['ws://10.0.0.1:39120', 'wss://x/y', 'bad;x']);
    expect(domains).toEqual(['ws://10.0.0.1:39120', 'wss://x/y']);
    const doc = materializeWidget('x', { ...opts, connectDomains: ['ws://10.0.0.1:39120'] });
    expect(doc).toContain('connect-src https://cdnjs.cloudflare.com https://esm.sh https://cdn.jsdelivr.net https://unpkg.com ws://10.0.0.1:39120');
  });

  it('标准 MCP Apps 初始化响应与初始 tool-result 归一', () => {
    const init = mcpAppsInitializeResult({ theme: 'dark', locale: 'zh-CN', displayMode: 'inline' });
    expect(init.protocolVersion).toBe('2026-01-26');
    expect(init.hostCapabilities).toEqual({
      serverTools: {},
      openLinks: {},
      downloadFile: {},
      message: { text: {}, image: {}, resource: {} },
      updateModelContext: { text: {}, resource: {}, structuredContent: {} },
    });
    expect(init.displayMode).toBe('inline');
    expect(init.hostContext).toMatchObject({
      theme: 'dark',
      locale: 'zh-CN',
      displayMode: 'inline',
      availableDisplayModes: ['inline', 'pip'],
    });
    const notify = widgetToolResultNotifyParams('ok', { content: [{ type: 'text', text: 'ok' }] });
    expect(notify.isError).toBeUndefined();
    expect(notify.content).toEqual([{ type: 'text', text: 'ok' }]);
    expect(notify.result).toBeUndefined();
  });

  it('内联高度钳位：非法回默认 320，合法夹在 180 与 min(640, 70vh)', () => {
    expect(clampWidgetInlineHeight(0)).toBe(320);
    expect(clampWidgetInlineHeight(NaN)).toBe(320);
    expect(clampWidgetInlineHeight(80)).toBe(180);
    expect(clampWidgetInlineHeight(400, 1000)).toBe(400);
    expect(clampWidgetInlineHeight(1200, 1000)).toBe(640);
    expect(clampWidgetInlineHeight(1200, 600)).toBe(420);
  });
});

describe('widgetMessageContentOf', () => {
  it('文本 + 图片混合 → 文本保留、图片转待上传 base64', () => {
    const parsed = widgetMessageContentOf([
      { type: 'text', text: '看这张图' },
      { type: 'image', mimeType: 'image/png', data: 'aGVsbG8=' },
    ]);
    expect(parsed).toEqual({
      ok: true,
      text: '看这张图',
      images: [{ name: 'widget-image-1.png', mediaType: 'image/png', data: 'aGVsbG8=' }],
    });
  });

  it('支持单个 content 对象、剥 data: 前缀、拒绝坏图与空消息', () => {
    expect(widgetMessageContentOf({ type: 'text', text: 'hi' })).toEqual({ ok: true, text: 'hi', images: [] });
    expect(
      widgetMessageContentOf({ type: 'image', mimeType: 'image/jpeg', data: 'data:image/jpeg;base64,/9j/' }),
    ).toMatchObject({ ok: true, images: [{ name: 'widget-image-1.jpg', mediaType: 'image/jpeg' }] });
    expect(widgetMessageContentOf([{ type: 'image', mimeType: 'image/png', data: 'not base64!' }]).ok).toBe(false);
    expect(widgetMessageContentOf([{ type: 'text', text: '   ' }]).ok).toBe(false);
    expect(widgetMessageContentOf([{ type: 'video', data: 'x' }]).ok).toBe(false);
  });
});
