import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CLAUDE_ACTIVITY } from '../activity.js';
import { frameFacts } from '../event-source.js';

let dir: string;
let savedHome: { HOME?: string; USERPROFILE?: string };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'weave-activity-'));
  // jobs/scheduled_tasks 的真落点在 home / 项目档下：home 指临时目录（绝不读本机真 ~/.claude）。
  savedHome = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = dir;
  process.env.USERPROFILE = dir;
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  if (savedHome.HOME === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome.HOME;
  if (savedHome.USERPROFILE === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = savedHome.USERPROFILE;
});

const assistantEntry = (text: string, ts: string) => ({
  type: 'assistant',
  timestamp: ts,
  isSidechain: true,
  message: { id: `m-${ts}`, content: [{ type: 'text', text }] },
});

describe('CLAUDE_ACTIVITY.sessionActivity', () => {
  it('扫 subagents 目录：agent-<id>.jsonl + meta 给 agentType/description/startedAt', async () => {
    // 真实布局：<slug>/<会话id>.jsonl + <slug>/<会话id>/subagents/
    const subagents = join(dir, 'sess', 'subagents');
    mkdirSync(subagents, { recursive: true });
    const transcript = join(subagents, 'agent-abc123.jsonl');
    writeFileSync(
      transcript,
      JSON.stringify({
        ...assistantEntry('hello', '2026-11-04T10:00:00.000Z'),
        message: {
          id: 'm1',
          model: 'claude-sonnet-4-5',
          content: [{ type: 'text', text: 'hello' }],
        },
      }),
    );
    writeFileSync(
      join(subagents, 'agent-abc123.meta.json'),
      JSON.stringify({ agentType: 'Explore', description: 'scan repo' }),
    );
    writeFileSync(join(subagents, 'not-an-agent.jsonl'), '');

    const snap = await CLAUDE_ACTIVITY.sessionActivity({
      sessionId: 'no-tasks-here',
      transcriptPath: join(dir, 'sess.jsonl'),
    });
    expect(snap?.agents).toHaveLength(1);
    expect(snap?.agents[0]).toMatchObject({
      agentId: 'abc123',
      agentType: 'Explore',
      description: 'scan repo',
      model: 'claude-sonnet-4-5',
      status: 'running',
      startedAt: '2026-11-04T10:00:00.000Z',
    });
  });

  it('meta 缺失时仍出行（只给 id），目录不存在时 agents 为空', async () => {
    const subagents = join(dir, 'sess', 'subagents');
    mkdirSync(subagents, { recursive: true });
    writeFileSync(join(subagents, 'agent-xyz.jsonl'), JSON.stringify(assistantEntry('a', '2026-11-04T10:00:00.000Z')));

    const snap = await CLAUDE_ACTIVITY.sessionActivity({
      sessionId: 'x',
      transcriptPath: join(dir, 'sess.jsonl'),
    });
    expect(snap?.agents[0]).toMatchObject({ agentId: 'xyz', status: 'running' });
    expect(snap?.agents[0]?.agentType).toBeUndefined();

    const none = await CLAUDE_ACTIVITY.sessionActivity({ sessionId: 'x', transcriptPath: null });
    expect(none?.agents).toEqual([]);
    // tasks 目录不存在 → null（清空的清单不展示，也不从事件账重建）
    expect(none?.tasks).toBeNull();
  });
});

describe('CLAUDE_ACTIVITY.agentTranscript', () => {
  it('按 offset 增量读 assistant 正文（isSidechain 恒真也照给）', async () => {
    const path = join(dir, 'agent-1.jsonl');
    const l1 = JSON.stringify(assistantEntry('第一段', '2026-11-04T10:00:00.000Z'));
    const l2 = JSON.stringify(assistantEntry('第二段', '2026-11-04T10:00:05.000Z'));
    writeFileSync(path, `${l1}\n`);
    const first = await CLAUDE_ACTIVITY.agentTranscript({ transcriptPath: path });
    expect(first?.segs.map((s) => s.text)).toEqual(['第一段']);
    expect(first?.nextOffset).toBeNull(); // 读到文件尾

    writeFileSync(path, `${l1}\n${l2}\n`);
    const second = await CLAUDE_ACTIVITY.agentTranscript({ transcriptPath: path, offset: 0 });
    expect(second?.segs.map((s) => s.text)).toEqual(['第一段', '第二段']);
  });

  it('文件不存在 → null', async () => {
    expect(await CLAUDE_ACTIVITY.agentTranscript({ transcriptPath: join(dir, 'nope.jsonl') })).toBeNull();
  });
});

describe('CLAUDE_ACTIVITY.shellOutput', () => {
  it('按 cwdSlug 落点读 tail，超限标 truncated', async () => {
    // 用本进程 tmpdir 派生 slug 落一个合法文件：cwd 取 dir 的父级形态没法控制，
    // 故直接构造 cwdSlug(dir)
    const slug = dir.replace(/[^A-Za-z0-9.-]/g, '-');
    const outDir = join(tmpdir(), 'claude', slug, 'sess-1', 'tasks');
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, 't1.output'), 'x'.repeat(100));

    const r = await CLAUDE_ACTIVITY.shellOutput({ taskId: 't1', sessionId: 'sess-1', cwd: dir, bytes: 10 });
    expect(r?.truncated).toBe(true);
    expect(r?.text.length).toBeLessThanOrEqual(10);

    rmSync(join(tmpdir(), 'claude', slug), { recursive: true, force: true });
  });

  it('cwd 缺失或文件不存在 → null', async () => {
    expect(await CLAUDE_ACTIVITY.shellOutput({ taskId: 't', sessionId: 's', cwd: null })).toBeNull();
    expect(await CLAUDE_ACTIVITY.shellOutput({ taskId: 'nope', sessionId: 's', cwd: dir })).toBeNull();
  });

  it('目录段是宿主散列：按盘上扫找输出；outputPath 优先；尾部退出标记', async () => {
    const slug = `hash-${process.pid}-${Date.now()}`;
    const outDir = join(tmpdir(), 'claude', slug, 'old-sess', 'tasks');
    mkdirSync(outDir, { recursive: true });
    try {
      const outPath = join(outDir, 'th1.output');
      writeFileSync(outPath, 'building...\n');
      const r = await CLAUDE_ACTIVITY.shellOutput({ taskId: 'th1', sessionId: 'old-sess', cwd: dir });
      expect(r?.text).toContain('building...');
      // outputPath 命中优先（即使会话段不同）
      writeFileSync(outPath, 'from-path\n');
      const viaPath = await CLAUDE_ACTIVITY.shellOutput({
        taskId: 'th1',
        sessionId: 'whatever',
        cwd: null,
        outputPath: outPath,
      });
      expect(viaPath?.text).toContain('from-path');
      // 输出尾部退出标记
      expect(await CLAUDE_ACTIVITY.shellExited?.({ taskId: 'th1', sessionId: 'old-sess', cwd: dir })).toBe(false);
      writeFileSync(outPath, 'done\n[exited with code 0]\n');
      expect(await CLAUDE_ACTIVITY.shellExited?.({ taskId: 'th1', sessionId: 'old-sess', cwd: dir })).toBe(true);
      writeFileSync(outPath, 'stopped\n[killed]\n');
      expect(await CLAUDE_ACTIVITY.shellExited?.({ taskId: 'th1', sessionId: 'old-sess', cwd: dir })).toBe(true);
      // 白名单：tmpdir/claude 之外的 outputPath 不认（回落盘上合法文件）
      const outside = join(dir, 'th1.output');
      writeFileSync(outside, 'outside\n');
      const hit = await CLAUDE_ACTIVITY.shellOutput({
        taskId: 'th1',
        sessionId: 'old-sess',
        cwd: null,
        outputPath: outside,
      });
      expect(hit?.text).toContain('[killed]');
    } finally {
      rmSync(join(tmpdir(), 'claude', slug), { recursive: true, force: true });
    }
  });
});

describe('frameFacts：backgroundTasks 元数据与 bgShell', () => {
  it('Stop 的 background_tasks 带 type/description/agent_type/command', () => {
    const facts = frameFacts({
      eventType: 'Stop',
      toolName: null,
      toolResponse: null,
      raw: {
        background_tasks: [
          { id: 'a1', type: 'subagent', status: 'running', description: 'scan', agent_type: 'Explore' },
          { id: 'sh1', type: 'shell', status: 'running', command: 'npm test' },
        ],
      },
    });
    expect(facts.backgroundTasks).toEqual([
      expect.objectContaining({ id: 'a1', type: 'subagent', description: 'scan', agentType: 'Explore' }),
      expect.objectContaining({ id: 'sh1', type: 'shell', command: 'npm test' }),
    ]);
  });

  it('PostToolUse(Bash) 的 tool_response.backgroundTaskId → bgShell', () => {
    const facts = frameFacts({
      eventType: 'PostToolUse',
      toolName: 'Bash',
      toolResponse: { backgroundTaskId: 'sh9' },
      raw: null,
    });
    expect(facts.bgShell).toEqual({ taskId: 'sh9' });
  });

  it('Stop 的 session_crons 快照（坏条目滤除；非数组不入）与 SendMessage 出生标记', () => {
    const facts = frameFacts({
      eventType: 'Stop',
      toolName: null,
      toolResponse: null,
      raw: {
        session_crons: [
          { id: 'c1', schedule: '6 10 * * *', recurring: false, prompt: 'check' },
          { id: 'bad' },
        ],
      },
    });
    expect(facts.sessionCrons).toEqual([{ id: 'c1', schedule: '6 10 * * *', recurring: false, prompt: 'check' }]);
    expect(
      frameFacts({ eventType: 'Stop', toolName: null, toolResponse: null, raw: { session_crons: 'nope' } })
        .sessionCrons,
    ).toBeUndefined();
    expect(
      frameFacts({ eventType: 'PostToolUse', toolName: 'SendMessage', toolResponse: null, raw: null }).sentMessage,
    ).toBe(true);
    expect(frameFacts({ eventType: 'PostToolUse', toolName: 'Bash', toolResponse: null, raw: null }).sentMessage).toBeUndefined();
  });
});

describe('CLAUDE_ACTIVITY：jobs 后台会话与 durable crons', () => {
  const PROJ = () => join(dir, 'proj');
  const SESS = 'sess-jobs';

  it('jobs 扫描：sessionId 精确匹配优先、cwd 前缀归属、8hex 白名单、state.json 缺失跳过', async () => {
    const jobs = join(dir, '.claude', 'jobs');
    const mk = (id: string, state: Record<string, unknown>): void => {
      mkdirSync(join(jobs, id), { recursive: true });
      writeFileSync(join(jobs, id, 'state.json'), JSON.stringify(state));
    };
    mk('aaaaaaaa', { state: 'working', name: '本会话的', sessionId: SESS, cwd: 'D:\\elsewhere', inFlight: { tasks: 2, queued: 1 } });
    mk('bbbbbbbb', { state: 'idle', cwd: `${PROJ()}\\sub`, tempo: 'active' });
    mk('cccccccc', { state: 'done', cwd: 'D:\\other-proj' });
    mk('nothex!!', { state: 'working', sessionId: SESS });
    mkdirSync(join(jobs, 'dddddddd'), { recursive: true }); // 目录在、state.json 缺 = 出生竞态
    const snap = await CLAUDE_ACTIVITY.sessionActivity({
      sessionId: SESS,
      transcriptPath: null,
      projectPath: PROJ(),
    });
    const rows = snap?.backgroundSessions ?? [];
    expect(rows.map((r) => r.jobId).sort()).toEqual(['aaaaaaaa', 'bbbbbbbb']);
    expect(rows.find((r) => r.jobId === 'aaaaaaaa')).toMatchObject({
      state: 'working',
      name: '本会话的',
      pending: { tasks: 2, queued: 1 },
    });
    expect(rows.find((r) => r.jobId === 'bbbbbbbb')!.sessionId).toBeNull();
  });

  it('活跃态超过 24h 未更新按 stopped 兜底（宿主异常退出留下的幽灵 working）', async () => {
    const jobs = join(dir, '.claude', 'jobs');
    mkdirSync(join(jobs, 'eeeeeeee'), { recursive: true });
    const p = join(jobs, 'eeeeeeee', 'state.json');
    const old = new Date(Date.now() - 48 * 60 * 60 * 1000);
    writeFileSync(p, JSON.stringify({ state: 'working', cwd: PROJ(), updatedAt: old.getTime() }));
    utimesSync(p, old, old);
    const snap = await CLAUDE_ACTIVITY.sessionActivity({
      sessionId: SESS,
      transcriptPath: null,
      projectPath: PROJ(),
    });
    expect(snap?.backgroundSessions?.[0]).toMatchObject({ jobId: 'eeeeeeee', state: 'stopped' });
  });

  it('durable crons：createdBySessionId 过滤（别的会话创建的行不认）', async () => {
    const proj = PROJ();
    mkdirSync(join(proj, '.claude'), { recursive: true });
    writeFileSync(
      join(proj, '.claude', 'scheduled_tasks.json'),
      JSON.stringify({
        tasks: [
          { id: 'mine', cron: '37 9 30 11 *', prompt: 'my job', recurring: false, createdBySessionId: SESS },
          { id: 'theirs', cron: '0 9 * * *', prompt: 'other job', recurring: true, createdBySessionId: 'another' },
        ],
      }),
    );
    const snap = await CLAUDE_ACTIVITY.sessionActivity({
      sessionId: SESS,
      transcriptPath: null,
      projectPath: proj,
    });
    expect(snap?.crons).toEqual([
      { id: 'mine', schedule: '37 9 30 11 *', prompt: 'my job', recurring: false, source: 'durable' },
    ]);
    expect(await CLAUDE_ACTIVITY.sessionCrons!({ sessionId: SESS, projectPath: proj })).toEqual(snap?.crons);
  });

  it('文件缺席/无 projectPath → crons 空数组、backgroundSessions 空数组（静默回空）', async () => {
    const snap = await CLAUDE_ACTIVITY.sessionActivity({
      sessionId: SESS,
      transcriptPath: null,
      projectPath: PROJ(),
    });
    expect(snap?.crons).toEqual([]);
    expect(snap?.backgroundSessions).toEqual([]);
  });

  it('sessionCrons：坏 JSON 抛错（清扫器 fail-safe 保留会话），文件缺席回空', async () => {
    const proj = PROJ();
    await expect(CLAUDE_ACTIVITY.sessionCrons!({ sessionId: SESS, projectPath: proj })).resolves.toEqual([]);
    mkdirSync(join(proj, '.claude'), { recursive: true });
    writeFileSync(join(proj, '.claude', 'scheduled_tasks.json'), '{"tasks": [');
    await expect(CLAUDE_ACTIVITY.sessionCrons!({ sessionId: SESS, projectPath: proj })).rejects.toThrow();
  });
});

describe('CLAUDE_ACTIVITY：子 agent 头事实增量游标', () => {
  it('首行无 timestamp 取后续首个 timestamp；assistant 在 128KB 之后仍能读出 model', async () => {
    const subagents = join(dir, 'sess', 'subagents');
    mkdirSync(subagents, { recursive: true });
    const transcript = join(subagents, 'agent-far.jsonl');
    const pad = 'x'.repeat(160 * 1024);
    const first = JSON.stringify({ type: 'fork-context-ref', payload: pad });
    const second = JSON.stringify({ type: 'user', timestamp: '2026-11-04T09:00:00.000Z', message: { content: 'hi' } });
    const third = JSON.stringify({
      type: 'assistant',
      timestamp: '2026-11-04T09:00:01.000Z',
      message: { model: 'claude-far-model', content: [], pad },
    });
    writeFileSync(transcript, `${first}\n${second}\n${third}\n`);

    const snap = await CLAUDE_ACTIVITY.sessionActivity({
      sessionId: 'far',
      transcriptPath: join(dir, 'sess.jsonl'),
    });
    expect(snap?.agents[0]).toMatchObject({
      agentId: 'far',
      startedAt: '2026-11-04T09:00:00.000Z',
      model: 'claude-far-model',
    });
  });

  it('游标缓存：未变文件不重读；追加后从游标续扫；截断替换后重置', async () => {
    const subagents = join(dir, 'sess', 'subagents');
    mkdirSync(subagents, { recursive: true });
    const transcript = join(subagents, 'agent-cur.jsonl');
    writeFileSync(
      transcript,
      `${JSON.stringify({ type: 'user', timestamp: '2026-11-04T09:00:00.000Z' })}\n`,
    );
    const cache = new Map<string, unknown>();
    const port = {
      get: (k: string) => cache.get(k),
      set: (k: string, v: unknown) => void cache.set(k, v),
      delete: (k: string) => void cache.delete(k),
    };
    const read = async () =>
      (await CLAUDE_ACTIVITY.sessionActivity(
        { sessionId: 'cur', transcriptPath: join(dir, 'sess.jsonl') },
        port,
      ))!.agents[0]!;
    expect((await read()).model).toBeUndefined();
    const before = cache.size;

    appendFileSync(
      transcript,
      `${JSON.stringify({ type: 'assistant', message: { model: 'model-after-append' } })}\n`,
    );
    expect((await read()).model).toBe('model-after-append');
    expect(cache.size).toBe(before);

    writeFileSync(
      transcript,
      `${JSON.stringify({ type: 'user', timestamp: '2026-11-04T10:00:00.000Z' })}\n`,
    );
    const replaced = await read();
    expect(replaced.startedAt).toBe('2026-11-04T10:00:00.000Z');
    expect(replaced.model).toBeUndefined();
  });
});

describe('CLAUDE_ACTIVITY：workflow journal 阶段解析', () => {
  it('journal started/result 按 key 配对：phase 首现排序、result 翻 completed、全配对即 completed', async () => {
    const subagents = join(dir, 'sess', 'subagents');
    const wfDir = join(subagents, 'workflows', 'wf_abc123-x');
    mkdirSync(wfDir, { recursive: true });
    const journal = [
      JSON.stringify({ type: 'launched' }),
      JSON.stringify({ type: 'started', key: 'k1', agentId: 'a1', label: 'scope', phase: 'Scope' }),
      JSON.stringify({ type: 'started', key: 'k2', agentId: 'a2', label: 'search:a', phase: 'Search' }),
      JSON.stringify({ type: 'started', key: 'k3', agentId: 'a3', label: 'search:b', phase: 'Search' }),
      JSON.stringify({ type: 'result', key: 'k2', agentId: 'a2' }),
      'not-json', // 坏行跳过
      '',
    ].join('\n');
    writeFileSync(join(wfDir, 'journal.jsonl'), journal);

    const snap = await CLAUDE_ACTIVITY.sessionActivity({
      sessionId: 'x',
      transcriptPath: join(dir, 'sess.jsonl'),
    });
    const rows = snap?.workflows ?? [];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ runId: 'wf_abc123-x', status: 'running' });
    expect(rows[0]?.phases?.map((p) => p.name)).toEqual(['Scope', 'Search']);
    expect(rows[0]?.phases?.[0]?.agents).toEqual([
      { agentId: 'a1', label: 'scope', status: 'running' },
    ]);
    expect(rows[0]?.phases?.[1]?.agents).toEqual([
      { agentId: 'a2', label: 'search:a', status: 'completed' },
      { agentId: 'a3', label: 'search:b', status: 'running' },
    ]);
  });

  it('journal 缺失/无 started 行不出行；result 全配对 → status completed', async () => {
    const subagents = join(dir, 'sess', 'subagents');
    mkdirSync(join(subagents, 'workflows', 'wf_empty-1'), { recursive: true }); // 无 journal
    const wfDir = join(subagents, 'workflows', 'wf_done-2');
    mkdirSync(wfDir, { recursive: true });
    writeFileSync(
      join(wfDir, 'journal.jsonl'),
      [
        JSON.stringify({ type: 'started', key: 'k1', agentId: 'a1', label: 'x', phase: 'P1' }),
        JSON.stringify({ type: 'result', key: 'k1', agentId: 'a1' }),
      ].join('\n'),
    );

    const snap = await CLAUDE_ACTIVITY.sessionActivity({
      sessionId: 'x',
      transcriptPath: join(dir, 'sess.jsonl'),
    });
    const rows = snap?.workflows ?? [];
    expect(rows).toHaveLength(1); // wf_empty-1 无 journal 不出行
    expect(rows[0]).toMatchObject({ runId: 'wf_done-2', status: 'completed' });
  });
});
