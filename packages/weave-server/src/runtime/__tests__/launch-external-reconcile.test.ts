import { describe, expect, it } from 'vitest';
import { reconcileInstances, isTerminalStatus } from '../instance-registry.js';
import { AGENT_INSTANCE_STATUSES, type AgentInstanceRecord } from '../protocol.js';
import { AgentInstanceRepository } from '../../repositories/agent-instances.js';
import { ProjectRepository } from '../../repositories/projects.js';
import { openDatabase } from '../../db/db.js';

describe('launch external 实例的对账豁免', () => {
  it("'launched' 在状态词表里；isTerminalStatus 不认它（恒停状态，非终态）", async () => {
    expect(AGENT_INSTANCE_STATUSES).toContain('launched');
    expect(isTerminalStatus('launched')).toBe(false);
  });

  it('external 行（execution_mode=interactive）不进 listHeadless——Host 对账看不见它，不会被「Host 不再报」误判 failed', async () => {
    const db = openDatabase(':memory:');
    const projects = new ProjectRepository(db);
    const repo = new AgentInstanceRepository(db);
    const pid = projects.register({ path: 'C:/x', name: 'x', token: 't1', source: 'dashboard' }).id;
    repo.create({
      id: 'wlv-ext1',
      projectId: pid,
      harness: 'process',
      executionMode: 'interactive',
      workingDirectory: 'C:/x',
      command: 'pnpm dev',
      launchEntryId: 'le-1',
    });
    repo.markStatus('wlv-ext1', 'launched');
    const headless = repo.listHeadless();
    expect(headless.find((r) => r.id === 'wlv-ext1')).toBeUndefined();
    // 对账：known 不含它 → Host 不报也不会落 failed 计划。
    const plan = reconcileInstances(headless, []);
    expect(plan.lost.find((l) => l.id === 'wlv-ext1')).toBeUndefined();
  });

  it('external 行不被 liveHeadlessCounts / liveGroupedSessions 捞走（它们只取 headless）', async () => {
    const db = openDatabase(':memory:');
    const projects = new ProjectRepository(db);
    const repo = new AgentInstanceRepository(db);
    const pid = projects.register({ path: 'C:/y', name: 'y', token: 't2', source: 'dashboard' }).id;
    repo.create({
      id: 'wlv-ext2',
      projectId: pid,
      harness: 'process',
      executionMode: 'interactive',
      workingDirectory: 'C:/y',
      command: 'pnpm dev',
      launchEntryId: 'le-2',
    });
    repo.markStatus('wlv-ext2', 'launched');
    expect(repo.liveHeadlessCounts()[pid]).toBeUndefined();
    expect(repo.liveGroupedSessions().has('wlv-ext2')).toBe(false);
  });
});
