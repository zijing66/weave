import { describe, expect, it } from 'vitest';
import { widgetMetaOf, displayModeOf } from './widget-meta.js';

describe('widgetMetaOf', () => {
  it('SEP-1865 canonical 形：_meta.ui.resourceUri + visibility', () => {
    expect(
      widgetMetaOf({ ui: { resourceUri: 'ui://figma/panel.html', visibility: ['model', 'app'] } }),
    ).toEqual({ resourceUri: 'ui://figma/panel.html', visibility: ['model', 'app'], displayMode: null });
  });

  it('旧形 ui/resourceUri 兜底（visibility 派生全量）', () => {
    expect(widgetMetaOf({ 'ui/resourceUri': 'ui://old/x.html' })).toEqual({
      resourceUri: 'ui://old/x.html',
      visibility: ['model', 'app'],
      displayMode: null,
    });
  });

  it('canonical 带展示模式（openai/ui.preferredModelDisplayMode）', () => {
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
});

describe('displayModeOf', () => {
  it('openai/ui 缺席 → null', () => {
    expect(displayModeOf({})).toBeNull();
    expect(displayModeOf({ 'openai/ui': 'junk' })).toBeNull();
  });
});
