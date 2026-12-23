import { describe, expect, it } from 'vitest';
import { renderToString } from 'react-dom/server';
import { PaneLayoutGrid } from '../PaneLayoutGrid';

describe('PaneLayoutGrid', () => {
  it('空闲态不禁用文字选择，拖拽时才加 select-none', () => {
    const html = renderToString(
      <PaneLayoutGrid layout={null} renderPane={() => null} onAdjustWeights={() => {}} />,
    );
    expect(html).toContain('flex-1');
    expect(html).not.toContain('select-none');
  });
});
