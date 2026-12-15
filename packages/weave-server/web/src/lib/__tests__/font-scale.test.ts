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
