import { afterEach, describe, expect, it, vi } from 'vitest';
import { anchorPos } from '../font-scale';

// anchorPos 夹回视口要读视口尺寸（CSS px）；node 环境没有 window。
const viewport = (width: number, height: number): void => {
  vi.stubGlobal('window', { innerWidth: width, innerHeight: height });
};

describe('anchorPos（贴着触发按钮摆的弹层）', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // 项目行上的一枚按钮（靠视口底部：1280×720 下最下面那行）。
  const button = { left: 134, top: 608, right: 154, bottom: 628, width: 20, height: 20 };

  it('下方放得下：左对齐按钮、贴着它下方 4px', () => {
    viewport(1280, 720);
    expect(anchorPos({ ...button, top: 237, bottom: 257 }, 288, 149)).toEqual({ left: 134, top: 261 });
  });

  it('下方放不下：按弹层实际高度翻到按钮上方，不盖住按钮', () => {
    viewport(1280, 720);
    expect(anchorPos(button, 288, 149)).toEqual({ left: 134, top: 455 });
  });

  it('两头都放不下：夹回视口（顶边留 8px）', () => {
    viewport(1280, 300);
    expect(anchorPos({ ...button, top: 150, bottom: 170 }, 288, 149)).toEqual({ left: 134, top: 8 });
  });

  it('右侧放不下：左移到贴视口右边（留 8px）', () => {
    viewport(300, 720);
    expect(anchorPos({ ...button, left: 280, right: 300 }, 288, 149)).toEqual({ left: 8, top: 455 });
  });
});

describe('界面缩放：预览 / 保存 / 回退', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('预览实时生效但不落盘；保存才写 localStorage；关闭未保存回退到已保存值', async () => {
    const store = new Map<string, string>([['weave:fontScale', '100']]);
    const style = { zoom: '' };
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
    });
    vi.stubGlobal('document', { documentElement: { style } });
    vi.resetModules();
    const m = await import('../font-scale');
    m.setFontScale(110);
    expect(m.savedFontScale()).toBe(110);
    expect(store.get('weave:fontScale')).toBe('110');
    m.previewFontScale(125);
    expect(m.fontScale()).toBe(125);
    expect(m.savedFontScale()).toBe(110);
    expect(store.get('weave:fontScale')).toBe('110');
    expect(style.zoom).toBe('1.25');
    m.previewFontScale(m.savedFontScale());
    expect(m.fontScale()).toBe(110);
    expect(style.zoom).toBe('1.1');
  });
});
