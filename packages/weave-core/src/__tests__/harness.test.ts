import { describe, it, expect } from 'vitest';
import {
  HARNESS_COMPACTION,
  HARNESS_EVENTS,
  HARNESS_LIFECYCLE,
  HARNESS_NAMES,
  HARNESS_SESSION_CONTROL,
  INJECTABLE_EVENTS,
  TITLE_EFFECTIVE_EVENTS,
  effortLevelsForModel,
} from '../harness';

describe('TITLE_EFFECTIVE_EVENTS', () => {
  it('覆盖全部 harness 键，且 ⊆ INJECTABLE_EVENTS（能生效的必先可注入）', () => {
    expect(Object.keys(TITLE_EFFECTIVE_EVENTS).sort()).toEqual(Object.keys(HARNESS_EVENTS).sort());
    for (const [harness, events] of Object.entries(TITLE_EFFECTIVE_EVENTS)) {
      for (const event of events) {
        expect((INJECTABLE_EVENTS[harness as keyof typeof INJECTABLE_EVENTS] as readonly string[])).toContain(event);
      }
    }
  });

  it('claude：SessionStart/UserPromptSubmit——Claude Code 只在此应用 sessionTitle', () => {
    expect(TITLE_EFFECTIVE_EVENTS.claude).toEqual(['SessionStart', 'UserPromptSubmit']);
  });
});

describe('HARNESS_COMPACTION', () => {
  it('覆盖 HARNESS_EVENTS 的全部 harness 键', () => {
    expect(Object.keys(HARNESS_COMPACTION).sort()).toEqual(Object.keys(HARNESS_EVENTS).sort());
  });

  it('claude：PreCompact 起、SessionStart(source=compact) 收', () => {
    expect(HARNESS_COMPACTION.claude).toEqual({
      start: 'PreCompact',
      end: 'SessionStart',
      endSource: 'compact',
    });
  });

  it('claude：两个信号事件都在采集面内（不在面内 = 表里写了也收不到）', () => {
    expect(HARNESS_EVENTS.claude).toContain('PreCompact');
    expect(HARNESS_EVENTS.claude).toContain('SessionStart');
  });

  it('codex 占位全 null（无压缩信号）', () => {
    expect(HARNESS_COMPACTION.codex).toEqual({ start: null, end: null, endSource: null });
  });
});

describe('HARNESS_LIFECYCLE', () => {
  it('覆盖 HARNESS_EVENTS 的全部 harness 键', () => {
    expect(Object.keys(HARNESS_LIFECYCLE).sort()).toEqual(Object.keys(HARNESS_EVENTS).sort());
  });

  it('claude 分组关键字段（D7 表形）', () => {
    expect(HARNESS_LIFECYCLE.claude).toEqual({
      open: 'UserPromptSubmit',
      turnStart: [],
      close: ['Stop', 'StopFailure'],
      closeFailed: ['StopFailure'],
      sessionMarkers: ['SessionStart', 'SessionEnd'],
      subagentStop: 'SubagentStop',
      questionTools: ['AskUserQuestion', 'ExitPlanMode'],
      sessionExit: 'SessionEnd',
    });
  });

  it('codex：TurnAborted 只进 close 不进 closeFailed（用户自己断的不算失败）', () => {
    expect(HARNESS_LIFECYCLE.codex).toEqual({
      open: 'UserPromptSubmit',
      turnStart: [],
      close: ['Stop', 'TurnAborted'],
      closeFailed: [],
      sessionMarkers: ['SessionStart', 'SessionEnd'],
      subagentStop: 'SubagentStop',
      questionTools: [],
      sessionExit: 'SessionEnd',
    });
  });

  it('开/关组、标记与开轮信号都在采集面内（表外事件收不到，分组会失效）', () => {
    for (const harness of HARNESS_NAMES) {
      const spec = HARNESS_LIFECYCLE[harness];
      const names = [spec.open, ...spec.turnStart, ...spec.close, ...spec.closeFailed, ...spec.sessionMarkers];
      for (const name of names) expect(HARNESS_EVENTS[harness]).toContain(name);
    }
  });

  it('开轮信号不得同时是收尾信号（服务端判据跨 harness 取并集，同名即自相矛盾）', () => {
    const closing = new Set<string>();
    for (const spec of Object.values(HARNESS_LIFECYCLE)) {
      for (const name of spec.close) closing.add(name);
      for (const name of spec.sessionMarkers) closing.add(name);
      if (spec.sessionExit) closing.add(spec.sessionExit);
    }
    for (const spec of Object.values(HARNESS_LIFECYCLE)) {
      for (const name of spec.turnStart) expect(closing.has(name)).toBe(false);
    }
  });

  it('antigravity：回合在跑认宿主自己的 PreInvocation（open 靠兜底合成，到账早于算收尾的 SessionStart）', () => {
    expect(HARNESS_LIFECYCLE.antigravity.turnStart).toEqual(['PreInvocation']);
  });
});

describe('HARNESS_SESSION_CONTROL.codex', () => {
  it('推理档位含 persistent；模式标签覆盖 resolver 的全部取值', () => {
    const control = HARNESS_SESSION_CONTROL.codex;
    expect(control.effortLevels).toContain('persistent');
    expect(control.effortLevels[control.effortLevels.length - 1]).toBe('persistent');
    for (const mode of control.modeNames) expect(control.modeLabels?.[mode]).toBeTruthy();
    expect(control.modeLabels?.['bypassPermissions']).toBe('No approval');
    expect(control.modeLabels?.['default']).toBe('Ask for approval');
    expect(control.modeLabels?.['yolo']).toBe('YOLO');
  });
});

describe('effortLevelsForModel', () => {
  const control = {
    modeNames: [],
    modelNames: [],
    modelFactEvents: [],
    effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    modelEffortLevels: [
      { prefix: 'gemini-4-carbon', levels: ['low', 'medium', 'high'] },
      { prefix: 'gemini-4-carbon-pro', levels: ['low', 'medium', 'high', 'xhigh'] },
    ],
  };

  it('最长命中前缀生效（gemini-4-carbon-pro 命中四档，不被三档前缀盖住）', () => {
    expect(effortLevelsForModel(control, 'gemini-4-carbon-pro-medium')).toEqual([
      'low', 'medium', 'high', 'xhigh',
    ]);
    expect(effortLevelsForModel(control, 'gemini-4-carbon-medium')).toEqual(['low', 'medium', 'high']);
  });

  it('都不命中 / 表未声明关联 / 模型名未知 = 全梯子', () => {
    expect(effortLevelsForModel(control, 'ftm-flash')).toEqual(control.effortLevels);
    expect(effortLevelsForModel({ ...control, modelEffortLevels: undefined }, 'gemini-4-carbon-low')).toEqual(
      control.effortLevels,
    );
    expect(effortLevelsForModel(control, null)).toEqual(control.effortLevels);
  });
});
