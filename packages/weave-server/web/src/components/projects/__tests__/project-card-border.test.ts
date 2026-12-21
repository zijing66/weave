import { describe, expect, it } from 'vitest';
import { projectCardBorderClass } from '../project-card';

const failed = { kind: 'failed' as const, n: 1, turnFailed: true };
const inflight = { kind: 'inflight' as const, n: 1, turnFailed: false };
const draft = { kind: 'draft' as const, n: 1, turnFailed: false };

describe('projectCardBorderClass', () => {
  it('失败红压过「有更新」青，避免青色呼吸盖掉红框', () => {
    const cls = projectCardBorderClass({
      messageSignal: failed,
      hasUpdate: true,
      pendingQuestions: 0,
    });
    expect(cls).toContain('weave-breath-red');
    expect(cls).not.toContain('weave-breath-cyan');
  });

  it('优先级：待答 > 在途 > 有更新 > 草稿（黄压过蓝）', () => {
    expect(
      projectCardBorderClass({ messageSignal: draft, hasUpdate: true, pendingQuestions: 1 }),
    ).toContain('border-amber-400/60');
    expect(
      projectCardBorderClass({ messageSignal: inflight, hasUpdate: true, pendingQuestions: 0 }),
    ).toContain('border-amber-400/40');
    expect(
      projectCardBorderClass({ messageSignal: draft, hasUpdate: true, pendingQuestions: 0 }),
    ).toContain('weave-breath-cyan');
    expect(
      projectCardBorderClass({ messageSignal: draft, hasUpdate: false, pendingQuestions: 0 }),
    ).toContain('weave-breath-blue');
  });

  it('无信号不亮边框', () => {
    expect(
      projectCardBorderClass({ messageSignal: null, hasUpdate: false, pendingQuestions: 0 }),
    ).toBeNull();
  });
});
