/**
 * 对话滚动锚定的纯函数：原生滚动锚定探测 + 锚位目标 scrollTop。
 * 原生锚定（Chrome/Edge/Firefox）会自动补偿视口上方高度变化（懒激活、markdown
 * 重排、图片/渲染块撑高）；Safari 不支持，仍走手动 pageAnchor 重放。
 */

export function supportsNativeScrollAnchoring(
  css: { supports?: (prop: string, value: string) => boolean } | null | undefined = typeof CSS !==
  'undefined'
    ? CSS
    : null,
): boolean {
  try {
    return typeof css?.supports === 'function' && css.supports('overflow-anchor', 'auto');
  } catch {
    return false;
  }
}

/** 把锚节点滚回视口顶 offset 处所需的目标 scrollTop（绝对目标，与原生锚定幂等）。 */
export function anchorScrollTop(
  nodeTop: number,
  containerTop: number,
  scrollTop: number,
  offset: number,
): number {
  return nodeTop - containerTop + scrollTop - offset;
}
