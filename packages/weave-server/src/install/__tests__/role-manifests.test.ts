import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { COORDINATOR_PERSONA, COORDINATOR_SKILLS } from '../role-manifests.js';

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

  it('COORDINATOR_PERSONA：同 harness 一律原生 SendMessage，API 仅跨 harness/跨机/原生不可用', () => {
    expect(COORDINATOR_PERSONA).toContain('同 agent（同 harness）一律用宿主原生 SendMessage');
    expect(COORDINATOR_PERSONA).toContain('跨 agent（不同 harness）、跨机，或宿主原生通道确实不可用');
    expect(COORDINATOR_PERSONA).toContain('不要因为名字对不上就降级走 send_message');
    expect(COORDINATOR_PERSONA).not.toContain('确实认不出是哪一行');
    expect(COORDINATOR_PERSONA).not.toContain('拿不准就直接用 weave-sessions');
  });

  it('COORDINATOR_PERSONA：会话引用仅显式要求才转达，非自动投递指令', () => {
    expect(COORDINATOR_PERSONA).toContain('不是自动投递指令');
    expect(COORDINATOR_PERSONA).toContain('仅当用户明确要求转达');
    expect(COORDINATOR_PERSONA).toContain('不要向目标会话发消息');
    expect(COORDINATOR_PERSONA).not.toContain('用户要你把内容转达给那个会话');
  });

  it('派单归属：projects/<项目>/** 记录/测试归 <项目>，先调 resolve_task_project，new_session 带 taskPath', () => {
    expect(COORDINATOR_PERSONA).toContain('resolve_task_project');
    expect(COORDINATOR_PERSONA).toContain('projects/<项目>/**');
    expect(COORDINATOR_PERSONA).toContain('taskPath');
    const dispatch = COORDINATOR_SKILLS.find((s) => s.name === 'dispatch')?.body ?? '';
    expect(dispatch).toContain('resolve_task_project');
    expect(dispatch).toContain('taskPath');
    expect(dispatch).toContain('不归** superagent');
  });

  it('COORDINATOR_PERSONA：临时脚本落 projects/<项目>/.tmp/，通用脚本落 scripts/ 并优先调已有脚本', () => {
    expect(COORDINATOR_PERSONA).toContain('projects/<项目>/.tmp/');
    expect(COORDINATOR_PERSONA).toContain('projects/<项目>/scripts/');
    expect(COORDINATOR_PERSONA).toContain('不另写临时脚本');
  });

  it('COORDINATOR_PERSONA：超级代理仓自己的会话只从前台手动创建', () => {
    expect(COORDINATOR_PERSONA).toContain('超级代理仓自己的会话只从前台手动创建');
  });

  it('派单允许目标会话按需派多个子 agent 并行（视任务而定，非强制）', () => {
    expect(COORDINATOR_PERSONA).toContain('自行派多个子 agent 并行推进');
    expect(COORDINATOR_PERSONA).toContain('不强制每个会话都派子 agent');
    const dispatch = COORDINATOR_SKILLS.find((s) => s.name === 'dispatch')?.body ?? '';
    expect(dispatch).toContain('自行派多个子 agent 并行推进');
    expect(dispatch).toContain('不强制每个会话都派子 agent');
  });

  it('协调者流水账按项目追加 projects/<项目>/ledger.jsonl，纪要仍用 Markdown', () => {
    expect(COORDINATOR_PERSONA).toContain('projects/<项目>/ledger.jsonl');
    expect(COORDINATOR_PERSONA).toContain('每个项目一份');
    expect(COORDINATOR_PERSONA).toContain('一行一条紧凑 JSON');
    expect(COORDINATOR_PERSONA).toContain('纪要（做了什么、关键决定、产物位置）');
    expect(COORDINATOR_PERSONA).not.toContain('state/ledger.jsonl');
    const supervise = COORDINATOR_SKILLS.find((s) => s.name === 'supervise')?.body ?? '';
    expect(supervise).toContain('projects/<项目>/ledger.jsonl');
    expect(supervise).toContain('"kind":"patrol"');
    expect(supervise).not.toContain('state/supervise.md');
    const dispatch = COORDINATOR_SKILLS.find((s) => s.name === 'dispatch')?.body ?? '';
    expect(dispatch).toContain('projects/<项目>/ledger.jsonl');
    expect(dispatch).toContain('kind=dispatch');
  });

  it('weave-relay skill：目标已停先就绪再发闭环', () => {
    const text = skill('weave-relay');
    expect(text).toContain('目标已停：先就绪再发');
    expect(text).toContain('SessionStart');
    expect(text).toContain('wait');
    expect(text).toContain('ack');
    expect(text).toContain('同 harness 一律走原生通道');
    expect(text).toContain('不要因为名字对不上就降级走 API');
    expect(text).not.toContain('拿不准就直接走 `send_message`');
    expect(text).toContain('不是自动投递指令');
    expect(text).toContain('仅当用户明确要求转发时投递');
    expect(text).toContain('仅提及会话作为上下文/定位对象时，不要投递');
    expect(text).not.toContain('标注是发给目标会话的内容，不是给你的任务');
  });

  it('weave-user-guide skill：排障载明 wait 语义', () => {
    const text = skill('weave-user-guide');
    expect(text).toContain('SessionStart');
    expect(text).toContain('wait');
  });
});
