import { describe, it, expect, beforeAll } from 'vitest';
import { openDatabase } from '../../db/db.js';
import { ProjectRepository } from '../projects.js';
import { AgentInstanceRepository } from '../agent-instances.js';

describe('AgentInstanceRepository live counting', () => {
  const db = openDatabase(':memory:');
  const repo = new AgentInstanceRepository(db);

  beforeAll(() => {
    // FK：project 1/2/3 各登记一个（id 自增连续）。
    const projects = new ProjectRepository(db);
    for (const i of [1, 2, 3]) {
      projects.register({ path: `/w${i}`, name: `w${i}`, token: `t${i}`, source: 'init' });
    }
  });

  const create = (id: string, projectId: number, status: string, harness = 'claude'): void => {
    repo.create({ id, projectId, harness, executionMode: 'headless', workingDirectory: '/w', command: 'x' });
    if (status !== 'created') repo.markStatus(id, status as never);
  };

  it('liveHeadlessCounts counts only running/starting headless rows per project', () => {
    create('a1', 1, 'running');
    create('a2', 1, 'starting');
    create('a3', 1, 'exited');
    create('a4', 1, 'failed');
    create('a5', 2, 'running', 'shell');
    create('a6', 3, 'created'); // created 不算活
    db.prepare(`INSERT INTO agent_instances (id, project_id, harness, status, execution_mode, working_directory, command, created_at)
                VALUES ('a7', 2, 'claude', 'running', 'headless', '/w', 'x', ?)`).run(new Date().toISOString());
    expect(repo.liveHeadlessCounts()).toEqual({ 1: 2, 2: 2 });
  });

  it('bindSession：首绑即定；force = 同一 TUI 换会话时改绑（不能老挂在被切走的会话名下）', () => {
    create('b1', 1, 'running');
    const sessionOf = (id: string) =>
      (db.prepare('select harness_session_id from agent_instances where id = ?').get(id) as {
        harness_session_id: string | null;
      }).harness_session_id;

    repo.bindSession('b1', 'sess-a');
    repo.bindSession('b1', 'sess-b');
    expect(sessionOf('b1')).toBe('sess-a');

    repo.bindSession('b1', 'sess-b', true);
    expect(sessionOf('b1')).toBe('sess-b');
  });

  it('liveShellOf returns the newest live shell instance only', () => {
    create('s1', 1, 'exited', 'shell');
    create('s2', 1, 'running', 'shell');
    create('s3', 1, 'running', 'claude');
    const shell = repo.liveShellOf(1);
    expect(shell?.id).toBe('s2');
    expect(repo.liveShellOf(4)).toBeNull();
  });

  it('liveGroupedSessions：已绑按 harness_session_id、未绑按 instanceId（占位行同进 web 组）', () => {
    create('g1', 1, 'running');
    repo.bindSession('g1', 'sess-g1');
    create('g2', 1, 'running'); // 未建档（agy 首条消息前）
    create('g3', 2, 'exited'); // 不活，不入组
    const grouped = repo.liveGroupedSessions();
    expect(grouped.get('sess-g1')).toBe(1);
    expect(grouped.get('g2')).toBe(1);
    expect(grouped.has('g3')).toBe(false);
  });

  it('unsettledBySession：只认最近一行——重启留下的 failed 旧行不把后来手动关掉的会话算进去', () => {
    // 重启前在跑（对账判 failed）→ 用户重开 → 手动关掉终端
    create('v1', 1, 'created');
    repo.markFailed('v1', 'runtime host no longer reports this instance');
    repo.bindSession('v1', 'sess-v1');
    create('v2', 1, 'exited');
    repo.bindSession('v2', 'sess-v1');
    expect(repo.unsettledBySession('sess-v1')).toBe(false);

    // 重开之后还开着（后来又在跑）：最近一行不是 exited，照旧算
    create('v3', 1, 'running');
    repo.bindSession('v3', 'sess-v1');
    expect(repo.unsettledBySession('sess-v1')).toBe(true);
  });

  it('markRunning：created 与 starting 都推进到 running，已退出/失败的不复活', () => {
    const statusOf = (id: string) =>
      (db.prepare('select status from agent_instances where id = ?').get(id) as { status: string }).status;
    create('r1', 1, 'created');
    repo.markRunning('r1'); // started 事件先于 spawn 回执到达
    expect(statusOf('r1')).toBe('running');
    repo.markStarting('r1', 'host', 1); // 晚到的 markStarting 不把 running 拨回 starting
    expect(statusOf('r1')).toBe('running');
    create('r2', 1, 'starting');
    repo.markRunning('r2');
    expect(statusOf('r2')).toBe('running');
    create('r3', 1, 'exited');
    repo.markRunning('r3');
    expect(statusOf('r3')).toBe('exited');
    create('r4', 1, 'failed');
    repo.markRunning('r4');
    expect(statusOf('r4')).toBe('failed');
  });

  it('headlessBindingOf：unsettled / exited / none 三态（unsettledBySession 只是它的活跃投影）', () => {
    create('hb1', 1, 'running');
    repo.bindSession('hb1', 'sess-hb1');
    create('hb2', 1, 'exited');
    repo.bindSession('hb2', 'sess-hb2');
    create('hb3', 1, 'failed');
    repo.bindSession('hb3', 'sess-hb3');
    expect(repo.headlessBindingOf('sess-hb1')).toBe('unsettled');
    expect(repo.headlessBindingOf('sess-hb2')).toBe('exited');
    expect(repo.headlessBindingOf('sess-hb3')).toBe('unsettled');
    expect(repo.headlessBindingOf('sess-hb-none')).toBe('none');
  });

  it('unsettledBySession：活行与随 Host 丢失（对账判 failed）的行都算，exited 不算', () => {
    // 重启电脑后：旧实例行在 daemon 首连 Host 时被对账判 failed，早于拉起首轮扫描
    create('u1', 1, 'created');
    repo.markFailed('u1', 'runtime host no longer reports this instance');
    repo.bindSession('u1', 'sess-u1');
    create('u2', 1, 'running');
    repo.bindSession('u2', 'sess-u2');
    create('u3', 1, 'exited');
    repo.bindSession('u3', 'sess-u3');
    expect(repo.unsettledBySession('sess-u1')).toBe(true);
    expect(repo.unsettledBySession('sess-u2')).toBe(true);
    expect(repo.unsettledBySession('sess-u3')).toBe(false);
    expect(repo.unsettledBySession('sess-external')).toBe(false);
  });
});
