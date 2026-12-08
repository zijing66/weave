import { describe, expect, it } from 'vitest';
import { materializeWidget } from '@/lib/widget-runtime';

const opts = {
  theme: 'dark' as const,
  vars: { '--w-neutral-950': '23 23 23' },
  init: { displayMode: 'inline' as const, locale: 'zh-CN', state: { a: 1 } },
};

describe('materializeWidget', () => {
  it('产出完整文档：CSP meta + 主题别名 + openai shim + 双向桥 + init 引导', () => {
    const doc = materializeWidget('<b>hi</b>', opts);
    expect(doc).toContain('<!doctype html>');
    expect(doc).toContain('Content-Security-Policy');
    expect(doc).toContain('--background: rgb(23 23 23)');
    expect(doc).toContain('window.openai');
    expect(doc).toContain('setWidgetState');
    expect(doc).toContain('sendFollowUpMessage');
    expect(doc).toContain('callTool');
    expect(doc).toContain('widget-ready');
    expect(doc).toContain('__WEAVE_WIDGET_BOOT');
    expect(doc).toContain('<b>hi</b>');
  });

  it('init 载荷 JSON 安全（`</script>` 转义后注不破文档）', () => {
    const doc = materializeWidget('x', {
      ...opts,
      init: { displayMode: null, locale: 'en', state: { s: '</script><script>alert(1)</script>' } },
    });
    const bootLine = doc.split('\n').find((l) => l.includes('__WEAVE_WIDGET_BOOT')) ?? '';
    const payload = bootLine.replace(/<\/script>$/, '');
    expect(payload).toContain('\\u003c');
    expect(payload).not.toContain('</script>');
  });

  it('主题 light 时注入 light 别名值', () => {
    const doc = materializeWidget('x', { ...opts, theme: 'light', vars: { '--w-neutral-50': '250 250 250' } });
    expect(doc).toContain('color-scheme: light');
    expect(doc).toContain('--background: rgb(250 250 250)');
  });
});
