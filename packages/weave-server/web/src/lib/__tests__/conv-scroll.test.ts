import { describe, it, expect } from 'vitest';
import { anchorScrollTop, supportsNativeScrollAnchoring } from '../conv-scroll';

describe('supportsNativeScrollAnchoring', () => {
  it('CSS.supports 认 overflow-anchor 才为 true', () => {
    expect(supportsNativeScrollAnchoring({ supports: (p, v) => p === 'overflow-anchor' && v === 'auto' })).toBe(true);
    expect(supportsNativeScrollAnchoring({ supports: () => false })).toBe(false);
  });

  it('CSS 缺席 / 无 supports / 抛错一律回落 false（Safari 与 node 测试环境）', () => {
    expect(supportsNativeScrollAnchoring(null)).toBe(false);
    expect(supportsNativeScrollAnchoring({})).toBe(false);
    expect(
      supportsNativeScrollAnchoring({
        supports: () => {
          throw new Error('boom');
        },
      }),
    ).toBe(false);
  });
});

describe('anchorScrollTop', () => {
  it('把锚节点滚回视口顶 offset 处', () => {
    // 容器顶 100、节点顶 260、当前 scrollTop 500、偏移 10 → 目标 650
    expect(anchorScrollTop(260, 100, 500, 10)).toBe(650);
  });

  it('幂等：锚已在原位时返回当前 scrollTop（与原生锚定叠加不双补）', () => {
    const containerTop = 100;
    const scrollTop = 500;
    const offset = 10;
    const nodeTop = containerTop + offset; // 节点已在视口顶 offset 处
    expect(anchorScrollTop(nodeTop, containerTop, scrollTop, offset)).toBe(scrollTop);
  });
});
