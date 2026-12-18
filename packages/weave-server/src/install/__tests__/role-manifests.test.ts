import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { COORDINATOR_PERSONA } from '../role-manifests.js';

const skill = (name: string): string =>
  readFileSync(
    fileURLToPath(
      new URL(
        `../../../../weave-templates/src/resources/weave-market/plugins/core-skills/${name}/skills/${name}/SKILL.md`,
        import.meta.url,
      ),
    ),
    'utf8',
  );

describe('协调者人设与跨会话投递 skill 的等待纪律', () => {
  it('COORDINATOR_PERSONA：恢复后等就绪再发（ack session-start / wait:true / SessionStart）', () => {
    expect(COORDINATOR_PERSONA).toContain('ack');
    expect(COORDINATOR_PERSONA).toContain('session-start');
    expect(COORDINATOR_PERSONA).toContain('wait:true');
    expect(COORDINATOR_PERSONA).toContain('SessionStart');
    expect(COORDINATOR_PERSONA).toContain('不要立刻原生发');
  });

  it('weave-relay skill：目标已停先就绪再发闭环', () => {
    const text = skill('weave-relay');
    expect(text).toContain('目标已停：先就绪再发');
    expect(text).toContain('SessionStart');
    expect(text).toContain('wait');
    expect(text).toContain('ack');
  });

  it('weave-user-guide skill：排障载明 wait 语义', () => {
    const text = skill('weave-user-guide');
    expect(text).toContain('SessionStart');
    expect(text).toContain('wait');
  });
});
