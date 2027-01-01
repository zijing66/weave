import { describe, expect, it } from 'vitest';
import { effortLevelsForModelOf, modeLabelOf, modeTintOf } from '../harness-catalog-core';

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

describe('effortLevelsForModelOf', () => {
  const control = {
    modeNames: [],
    modelNames: [],
    modelFactEvents: [],
    effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
  };

  it('宿主模型目录声明的档位优先（按全梯子顺序取交集），未知模型回落全梯子', () => {
    const models = [
      { alias: 'gpt-6-luna', actual: 'GPT-6-Luna', effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
      { alias: 'ftm', actual: 'ftm', effortLevels: ['high'] },
      { alias: 'x', actual: 'X', effortLevels: ['persistent'] },
    ];
    expect(effortLevelsForModelOf(control, 'gpt-6-luna', models)).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    expect(effortLevelsForModelOf(control, 'ftm', models)).toEqual(['high']);
    expect(effortLevelsForModelOf(control, 'unknown', models)).toEqual(control.effortLevels);
    // 宿主某模型声明的档位与全梯子无交集：不把滑条变成空壳，退回全梯子
    expect(effortLevelsForModelOf(control, 'x', models)).toEqual(control.effortLevels);
  });
});
