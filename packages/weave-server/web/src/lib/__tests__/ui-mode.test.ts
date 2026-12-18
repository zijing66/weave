import { describe, expect, it } from 'vitest';
import {
  isPhysicalKeyboardEvent,
  resolveInputMode,
  resolveLayoutMode,
  viewportInfoOf,
  type InputCapabilities,
} from '../ui-mode';

const caps = (p: Partial<InputCapabilities> = {}): InputCapabilities => ({
  finePointer: false,
  hover: false,
  touch: true,
  keyboard: false,
  ...p,
});

describe('viewportInfoOf / resolveLayoutMode', () => {
  it('手机竖屏与横屏都落 mobile（横屏靠高度 compact）', () => {
    expect(resolveLayoutMode('auto', viewportInfoOf(390, 844))).toBe('mobile');
    expect(resolveLayoutMode('auto', viewportInfoOf(844, 390))).toBe('mobile');
  });

  it('平板竖屏落 tablet，平板横屏与桌面落 desktop', () => {
    expect(resolveLayoutMode('auto', viewportInfoOf(768, 1024))).toBe('tablet');
    expect(resolveLayoutMode('auto', viewportInfoOf(1024, 768))).toBe('desktop');
    expect(resolveLayoutMode('auto', viewportInfoOf(1366, 768))).toBe('desktop');
  });

  it('手动偏好覆盖自动判定', () => {
    const phone = viewportInfoOf(390, 844);
    expect(resolveLayoutMode('desktop', phone)).toBe('desktop');
    expect(resolveLayoutMode('tablet', phone)).toBe('tablet');
    const desktop = viewportInfoOf(1440, 900);
    expect(resolveLayoutMode('mobile', desktop)).toBe('mobile');
  });
});

describe('resolveInputMode', () => {
  it('自动：精细指针 / hover / 物理键盘兜底为 pointer，纯触屏为 touch', () => {
    expect(resolveInputMode('auto', caps({ finePointer: true }), null)).toBe('pointer');
    expect(resolveInputMode('auto', caps({ hover: true }), null)).toBe('pointer');
    expect(resolveInputMode('auto', caps({ keyboard: true }), null)).toBe('pointer');
    expect(resolveInputMode('auto', caps(), null)).toBe('touch');
  });

  it('自动：最近输入优先（last-input-wins）', () => {
    expect(resolveInputMode('auto', caps({ finePointer: true }), 'touch')).toBe('touch');
    expect(resolveInputMode('auto', caps(), 'pointer')).toBe('pointer');
  });

  it('手动偏好覆盖自动判定', () => {
    expect(resolveInputMode('touch', caps({ finePointer: true }), 'pointer')).toBe('touch');
    expect(resolveInputMode('pointer', caps(), 'touch')).toBe('pointer');
  });
});

describe('isPhysicalKeyboardEvent', () => {
  const ev = (p: Partial<KeyboardEvent>): KeyboardEvent =>
    ({
      isTrusted: true,
      isComposing: false,
      key: 'a',
      code: 'KeyA',
      keyCode: 65,
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      ...p,
    }) as KeyboardEvent;

  it('修饰键 / 导航键 / 功能键 / 可辨物理键码算物理键盘', () => {
    expect(isPhysicalKeyboardEvent(ev({ ctrlKey: true }))).toBe(true);
    expect(isPhysicalKeyboardEvent(ev({ key: 'Tab', code: 'Tab' }))).toBe(true);
    expect(isPhysicalKeyboardEvent(ev({ key: 'F5', code: 'F5' }))).toBe(true);
    expect(isPhysicalKeyboardEvent(ev({}))).toBe(true);
  });

  it('软键盘 / 组字 / 非可信事件排除', () => {
    expect(isPhysicalKeyboardEvent(ev({ key: 'Unidentified', code: 'Unidentified', keyCode: 229 }))).toBe(false);
    expect(isPhysicalKeyboardEvent(ev({ isComposing: true }))).toBe(false);
    expect(isPhysicalKeyboardEvent(ev({ isTrusted: false }))).toBe(false);
    expect(isPhysicalKeyboardEvent(ev({ key: 'Unidentified', code: 'Unidentified' }))).toBe(false);
  });
});
