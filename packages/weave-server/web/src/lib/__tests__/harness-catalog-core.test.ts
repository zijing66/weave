import { describe, expect, it } from 'vitest';
import { modeLabelOf, modeTintOf } from '../harness-catalog-core';

describe('modeLabelOf', () => {
  it('宿主 modeLabels 命中则映射展示名，否则原样；空值仍 null', () => {
    const control = { modeLabels: { bypassPermissions: 'YOLO' } };
    expect(modeLabelOf(control, 'bypassPermissions')).toBe('YOLO');
    expect(modeLabelOf(control, 'default')).toBe('default');
    expect(modeLabelOf(control, null)).toBeNull();
    expect(modeLabelOf(undefined, 'plan')).toBe('plan');
  });

  it('tint 按原始词表位次取色（与展示映射无关）', () => {
    expect(
      modeTintOf(['default', 'acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions'], 'bypassPermissions'),
    ).toBe('#f87171');
    expect(modeTintOf(['default', 'bypassPermissions'], 'bypassPermissions')).toBe('#38bdf8');
    expect(modeTintOf(['default'], 'unknown')).toBeNull();
  });
});
