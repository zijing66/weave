import { describe, expect, it } from 'vitest';
import { matchRangesInText } from '../conv-highlight';

describe('matchRangesInText', () => {
  it('大小写不敏感、返回全部命中区间', () => {
    expect(matchRangesInText('Foo bar foo FOO', 'foo')).toEqual([
      [0, 3],
      [8, 11],
      [12, 15],
    ]);
  });

  it('空词与无命中', () => {
    expect(matchRangesInText('abc', '   ')).toEqual([]);
    expect(matchRangesInText('abc', 'x')).toEqual([]);
  });
});
