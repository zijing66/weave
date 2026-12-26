import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ANTIGRAVITY_ACTIVITY } from '../activity.js';
import { agyHome } from '../home.js';

/**
 * agy activity 文件面（2026-12-08 活体取证定案的行形夹具）：出生回执 = GENERIC 行
 * 「Created the following subagent:」后跟 JSON 块；子转录 = brain/<子uuid>/ 下
 * PLANNER_RESPONSE 行。agyHome 参数语义 = 家目录替身（dbe3cbcd 纪律）。
 */

describe('ANTIGRAVITY_ACTIVITY', () => {
  let home: string;
  let prevHome: { HOME?: string; USERPROFILE?: string };

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'weave-agy-activity-'));
    prevHome = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
    process.env.HOME = home;
    process.env.USERPROFILE = home;
  });
  afterEach(() => {
    if (prevHome.HOME === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome.HOME;
    if (prevHome.USERPROFILE === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevHome.USERPROFILE;
    rmSync(home, { recursive: true, force: true });
  });

  /** 父转录里的一枚出生回执（真实行形：GENERIC + 回执头 + JSON 块）。 */
  const spawnLine = (cid: string, subUuid: string): string => {
    const agyRoot = `${home.replace(/\\/g, '/')}/.gemini/antigravity-cli`;
    return JSON.stringify({
      type: 'GENERIC',
      created_at: '2026-12-08T08:00:00Z',
      content: `some preamble\nCreated the following subagent:\n${JSON.stringify({
        conversationId: cid,
        logAbsoluteUri: `file:///${agyRoot}/brain/${subUuid}/.system_generated/logs/transcript.jsonl`,
        workspaceUris: [`file:///${agyRoot}/proj`],
      })}\ntrailing`,
    });
  };

  it('kinds = 只声明 agents（agy 无 tasks/shell/crons 概念）', () => {
    expect(ANTIGRAVITY_ACTIVITY.kinds).toEqual(['agents']);
  });

  it('sessionActivity：GENERIC 出生回执 → agents 行 + 子转录路径归一', async () => {
    const cid = 'c1111111-2222-4333-8444-555555555555';
    const subUuid = 'd1111111-2222-4333-8444-555555555555';
    const agyRoot = agyHome(home);
    const parent = join(agyRoot, 'brain', 'parent', '.system_generated', 'logs', 'transcript.jsonl');
    mkdirSync(join(agyRoot, 'brain', 'parent', '.system_generated', 'logs'), { recursive: true });
    const subLog = join(agyRoot, 'brain', subUuid, '.system_generated', 'logs', 'transcript.jsonl');
    mkdirSync(join(agyRoot, 'brain', subUuid, '.system_generated', 'logs'), { recursive: true });
    writeFileSync(
      subLog,
      `${JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'gemini-4-carbon-medium', content: 'ok' })}\n`,
    );
    writeFileSync(parent, [spawnLine(cid, subUuid), JSON.stringify({ type: 'USER_INPUT', content: 'x' })].join('\n') + '\n');
    const snap = await ANTIGRAVITY_ACTIVITY.sessionActivity({ sessionId: 's', transcriptPath: parent });
    expect(snap).not.toBeNull();
    expect(snap!.agents).toHaveLength(1);
    expect(snap!.agents[0]).toMatchObject({
      agentId: cid,
      model: 'gemini-4-carbon-medium',
      transcriptPath: subLog,
      startedAt: '2026-12-08T08:00:00Z',
    });
    expect(snap!.tasks).toBeNull();
    expect(snap!.crons).toEqual([]);
    expect(snap!.backgroundSessions).toEqual([]);
    expect(snap!.workflows).toEqual([]);
  });

  it('同 cid 的回执去重；无回执 → 空 agents；转录缺 → 空面', async () => {
    const cid = 'c2222222-2222-4333-8444-555555555555';
    const parent = join(home, 'brain', 'p2', '.system_generated', 'logs', 'transcript.jsonl');
    mkdirSync(join(home, 'brain', 'p2', '.system_generated', 'logs'), { recursive: true });
    writeFileSync(parent, [spawnLine(cid, 'dup'), spawnLine(cid, 'dup2')].join('\n') + '\n');
    const snap = await ANTIGRAVITY_ACTIVITY.sessionActivity({ sessionId: 's', transcriptPath: parent });
    expect(snap!.agents).toHaveLength(1);
    expect((await ANTIGRAVITY_ACTIVITY.sessionActivity({ sessionId: 's', transcriptPath: null }))!.agents).toEqual([]);
    const missing = await ANTIGRAVITY_ACTIVITY.sessionActivity({ sessionId: 's', transcriptPath: join(home, 'nope.jsonl') });
    expect(missing!.agents).toEqual([]);
  });

  it('agentTranscript：增量读 PLANNER_RESPONSE 正文段（行边界截断）', async () => {
    const subUuid = 'e1111111-2222-4333-8444-555555555555';
    const subLog = join(agyHome(home), 'brain', subUuid, '.system_generated', 'logs', 'transcript.jsonl');
    mkdirSync(join(agyHome(home), 'brain', subUuid, '.system_generated', 'logs'), { recursive: true });
    const line1 = JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: '2026-12-08T08:01:00Z', content: '第一段回答' });
    const line2 = JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: '2026-12-08T08:02:00Z', content: '第二段' });
    // 写一行半（第二行不完整）——增量读只认完整行。
    writeFileSync(subLog, `${line1}\n${line2.slice(0, 20)}`);
    const first = await ANTIGRAVITY_ACTIVITY.agentTranscript({ transcriptPath: subLog });
    expect(first!.segs.map((s) => s.text)).toEqual(['第一段回答']);
    expect(first!.nextOffset).toBe(Buffer.byteLength(line1, 'utf8') + 1);
    // 补完第二行后从 offset 续读；nextOffset = 文件尾字节位（下一次调用才回 null）。
    writeFileSync(subLog, `${line1}\n${line2}\n`);
    const second = await ANTIGRAVITY_ACTIVITY.agentTranscript({ transcriptPath: subLog, offset: first!.nextOffset ?? 0 });
    expect(second!.segs.map((s) => s.text)).toEqual(['第二段']);
    expect(second!.nextOffset).toBe(Buffer.byteLength(`${line1}\n${line2}\n`, 'utf8'));
    const third = await ANTIGRAVITY_ACTIVITY.agentTranscript({ transcriptPath: subLog, offset: second!.nextOffset ?? 0 });
    expect(third!.segs).toEqual([]);
    expect(third!.nextOffset).toBeNull();
  });

  it('shellOutput 恒 null（agy 无后台 shell 输出文件）；subagentsDirOf 白名单 = brain 根', async () => {
    await expect(ANTIGRAVITY_ACTIVITY.shellOutput({ taskId: 't', cwd: null, sessionId: 's' })).resolves.toBeNull();
    const inBrain = join(agyHome(home), 'brain', 'x', 'logs', 'transcript.jsonl');
    expect(ANTIGRAVITY_ACTIVITY.subagentsDirOf(inBrain)).toBe(join(agyHome(home), 'brain'));
    expect(ANTIGRAVITY_ACTIVITY.subagentsDirOf(join(home, 'elsewhere', 't.jsonl'))).toBeNull();
    expect(ANTIGRAVITY_ACTIVITY.subagentsDirOf(null)).toBeNull();
  });
});
