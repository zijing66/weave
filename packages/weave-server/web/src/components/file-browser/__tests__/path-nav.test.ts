import { describe, expect, it } from 'vitest';
import { dirOfPath, parentDirOf, parentFocusPath } from '../path-nav';

describe('文件浏览路径导航', () => {
  it('dirOfPath 取文件所在目录，目录路径本身即目录', () => {
    expect(dirOfPath('src/a.ts')).toBe('src');
    expect(dirOfPath('a.ts')).toBe('');
    expect(dirOfPath('src/a/b.ts')).toBe('src/a');
  });

  it('parentDirOf 退一级，根返回空串', () => {
    expect(parentDirOf('src/a')).toBe('src');
    expect(parentDirOf('src')).toBe('');
    expect(parentDirOf('')).toBe('');
  });

  it('parentFocusPath 只认真正的祖先，并指向刚离开的那一层', () => {
    expect(parentFocusPath('src/a/b', 'src')).toBe('src/a');
    expect(parentFocusPath('src/a', '')).toBe('src');
    expect(parentFocusPath('src/a', 'src/a')).toBeNull();
    expect(parentFocusPath('other/a', 'src')).toBeNull();
    expect(parentFocusPath('', 'src')).toBeNull();
  });
});
