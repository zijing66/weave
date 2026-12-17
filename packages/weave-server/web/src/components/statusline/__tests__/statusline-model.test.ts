import { describe, it, expect } from 'vitest';
import type { StatuslineConfig } from '@/lib/api';
import {
  addRowConfig,
  dragSegmentsConfig,
  placeKeyInLineConfig,
  removeRowConfig,
  switchKeyInLineConfig,
  unplaceFromLineConfig,
  updateSegment,
} from '../statusline-model';

const config = (lines: StatuslineConfig['lines']): StatuslineConfig =>
  ({
    lines,
    segments: {
      project: { enabled: true, color: 'blue', backgroundColor: null, bold: false, merge: false, icon: '' },
      model: { enabled: true, color: 'green', backgroundColor: null, bold: false, merge: false, icon: '' },
      time: { enabled: true, color: 'white', backgroundColor: null, bold: false, merge: false, icon: '' },
    },
  }) as unknown as StatuslineConfig;

describe('statusline-model', () => {
  it('addRow / removeRow 合并被删行的块到相邻行', () => {
    const c0 = config([['project'], ['model', 'time']]);
    expect(addRowConfig(c0).lines).toEqual([['project'], ['model', 'time'], []]);
    expect(removeRowConfig(c0, 1).lines).toEqual([['project', 'model', 'time']]);
    expect(removeRowConfig(config([['project']]), 0).lines).toEqual([['project']]);
  });

  it('placeKeyInLine 先把 key 从所有行移除再追加', () => {
    const c = config([['project', 'model'], ['time']]);
    expect(placeKeyInLineConfig(c, 1, 'model').lines).toEqual([['project'], ['time', 'model']]);
  });

  it('switchKeyInLine 原位替换并移走目标 key', () => {
    const c = config([['project', 'model'], ['time']]);
    expect(switchKeyInLineConfig(c, 0, 'model', 'time').lines).toEqual([['project', 'time'], []]);
  });

  it('unplaceFromLine 只摘掉指定行的 key', () => {
    const c = config([['project', 'model'], ['time']]);
    expect(unplaceFromLineConfig(c, 0, 'project').lines).toEqual([['model'], ['time']]);
  });

  it('dragSegmentsConfig 支持同行换位、跨行移动与落到行容器', () => {
    const c = config([['project', 'model'], ['time']]);
    expect(
      dragSegmentsConfig(c, { key: 'project', fromLine: 0, overLine: 0, overContainer: false, overId: 'model' }).lines,
    ).toEqual([['model', 'project'], ['time']]);
    expect(
      dragSegmentsConfig(c, { key: 'project', fromLine: 0, overLine: 1, overContainer: false, overId: 'time' }).lines,
    ).toEqual([['model'], ['project', 'time']]);
    expect(
      dragSegmentsConfig(c, { key: 'project', fromLine: 0, overLine: 1, overContainer: true, overId: 'line-1' }).lines,
    ).toEqual([['model'], ['time', 'project']]);
  });

  it('updateSegment 只改目标块字段', () => {
    const c = config([['project']]);
    const next = updateSegment(c, 'project', { bold: true });
    expect(next.segments.project.bold).toBe(true);
    expect(next.segments.model.bold).toBe(false);
  });
});
