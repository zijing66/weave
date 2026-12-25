import { describe, expect, it } from 'vitest';
import { toolVisibilityOf, connectDomainsOf, widgetMetaOf, displayModeOf } from './widget-meta.js';

describe('widgetMetaOf', () => {
  it('SEP-1865 canonical 形：_meta.ui.resourceUri + visibility', () => {
    expect(
      widgetMetaOf({ ui: { resourceUri: 'ui://figma/panel.html', visibility: ['model', 'app'] } }),
    ).toEqual({ resourceUri: 'ui://figma/panel.html', visibility: ['model', 'app'], displayMode: null });
  });

  it('旧规范 deprecated 平铺形 ui/resourceUri 兜底（visibility 派生全量）', () => {
    expect(widgetMetaOf({ 'ui/resourceUri': 'ui://old/x.html' })).toEqual({
      resourceUri: 'ui://old/x.html',
      visibility: ['model', 'app'],
      displayMode: null,
    });
  });

  it('旧规范 openai/ui.preferredModelDisplayMode 兜底（canonical preferredDisplayMode 优先）', () => {
    expect(
      widgetMetaOf({
        ui: { resourceUri: 'ui://a/b.html' },
        'openai/ui': { preferredModelDisplayMode: 'fullscreen' },
      }),
    ).toEqual({
      resourceUri: 'ui://a/b.html',
      visibility: ['model', 'app'],
      displayMode: 'fullscreen',
    });
    expect(
      widgetMetaOf({
        ui: { resourceUri: 'ui://a/b.html', preferredDisplayMode: 'pip' },
        'openai/ui': { preferredModelDisplayMode: 'fullscreen' },
      })?.displayMode,
    ).toBe('pip');
  });

  it('canonical 展示模式：_meta.ui.preferredDisplayMode 与 availableDisplayModes（含 pip）', () => {
    expect(
      widgetMetaOf({
        ui: {
          resourceUri: 'ui://a/b.html',
          preferredDisplayMode: 'pip',
          availableDisplayModes: ['inline', 'pip', 'inline', 'junk'],
        },
      }),
    ).toEqual({
      resourceUri: 'ui://a/b.html',
      visibility: ['model', 'app'],
      displayMode: 'pip',
      availableDisplayModes: ['inline', 'pip'],
    });
    expect(
      displayModeOf({ ui: { preferredDisplayMode: 'pip' } }),
    ).toBe('pip');
    expect(
      displayModeOf({ 'openai/ui': { preferredModelDisplayMode: 'fullscreen' } }),
    ).toBe('fullscreen');
  });

  it('非 ui:// scheme / 无声明 / 非法输入 → null', () => {
    expect(widgetMetaOf({ ui: { resourceUri: 'https://not-ui/x.html' } })).toBeNull();
    expect(widgetMetaOf({})).toBeNull();
    expect(widgetMetaOf(null)).toBeNull();
    expect(widgetMetaOf('str')).toBeNull();
  });

  it('visibility 非法值过滤、空数组 fail closed；超长 URI 拒收', () => {
    expect(widgetMetaOf({ ui: { resourceUri: 'ui://a/b.html', visibility: ['model', 'junk'] } })?.visibility).toEqual([
      'model',
    ]);
    expect(widgetMetaOf({ ui: { resourceUri: 'ui://a/b.html', visibility: [] } })?.visibility).toEqual([]);
    expect(widgetMetaOf({ ui: { resourceUri: `ui://a/${'x'.repeat(5000)}.html` } })).toBeNull();
  });

  it('cardTools 不是规范字段：缺 resourceUri 只带 cardTools → null', () => {
    expect(widgetMetaOf({ ui: { cardTools: ['serial.channels.list'] } })).toBeNull();
  });
});

describe('toolVisibilityOf', () => {
  it('缺省（无 _meta / 无 ui / 无 visibility）→ model+app', () => {
    expect(toolVisibilityOf(null)).toEqual(['model', 'app']);
    expect(toolVisibilityOf({})).toEqual(['model', 'app']);
    expect(toolVisibilityOf({ ui: { resourceUri: 'ui://a/b.html' } })).toEqual(['model', 'app']);
  });

  it('app-only 辅助工具可无 resourceUri；非法/空数组 fail closed', () => {
    expect(toolVisibilityOf({ ui: { visibility: ['app'], cardTools: ['serial.channels.list'] } })).toEqual(['app']);
    expect(toolVisibilityOf({ ui: { visibility: ['model', 'junk', 'model'] } })).toEqual(['model']);
    expect(toolVisibilityOf({ ui: { visibility: [] } })).toEqual([]);
    expect(toolVisibilityOf({ ui: { visibility: 'app' } })).toEqual([]);
    expect(toolVisibilityOf({ ui: 'junk' })).toEqual([]);
  });
});

describe('displayModeOf', () => {
  it('openai/ui 缺席 → null', () => {
    expect(displayModeOf({})).toBeNull();
    expect(displayModeOf({ 'openai/ui': 'junk' })).toBeNull();
  });
});

describe('connectDomainsOf', () => {
  it('只放行明确协议的 CSP 来源，过滤注入字符', () => {
    expect(
      connectDomainsOf({
        ui: {
          csp: {
            connectDomains: ['ws://10.0.0.1:39120', 'wss://x/y', 'https://cdn.example', 'bad;script', 'ftp://x'],
          },
        },
      }),
    ).toEqual(['ws://10.0.0.1:39120', 'wss://x/y', 'https://cdn.example']);
    expect(connectDomainsOf(null)).toEqual([]);
  });
});
