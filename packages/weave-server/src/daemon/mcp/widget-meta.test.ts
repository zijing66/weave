import { describe, expect, it } from 'vitest';
import { connectDomainsOf, widgetMetaOf, displayModeOf } from './widget-meta.js';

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

  it('visibility 非法值过滤、空数组回全量；超长 URI 拒收', () => {
    expect(widgetMetaOf({ ui: { resourceUri: 'ui://a/b.html', visibility: ['model', 'junk'] } })?.visibility).toEqual([
      'model',
    ]);
    expect(widgetMetaOf({ ui: { resourceUri: 'ui://a/b.html', visibility: [] } })?.visibility).toEqual([
      'model',
      'app',
    ]);
    expect(widgetMetaOf({ ui: { resourceUri: `ui://a/${'x'.repeat(5000)}.html` } })).toBeNull();
  });

  it('cardTools 保真去重并限幅（缺省不带该字段）', () => {
    expect(
      widgetMetaOf({
        ui: { resourceUri: 'ui://a/b.html', cardTools: ['serial.channels.list', 'serial.channels.list', '', 3] },
      })?.cardTools,
    ).toEqual(['serial.channels.list']);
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
