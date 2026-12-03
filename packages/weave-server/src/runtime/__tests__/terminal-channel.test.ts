import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../../db/db.js';
import { ProjectRepository } from '../../repositories/projects.js';
import { AgentInstanceRepository } from '../../repositories/agent-instances.js';
import type { PromptTerminal } from '../../hooks/message-deliverer.js';
import { RuntimeSupervisor } from '../supervisor.js';
import { mergedTerminalChannel } from '../terminal-channel.js';

describe('mergedTerminalChannel.paneOfSession（web 会话没有 pane env 时的定位兜底）', () => {
  const external: PromptTerminal = {
    available: () => true,
    listPanes: async () => [],
    sendText: async () => {},
    sendKeys: async () => {},
    closePane: async () => {},
  };

  const setup = () => {
    const db = openDatabase(':memory:');
    const project = new ProjectRepository(db).register({
      path: '/w',
      name: 'w',
      token: 't',
      source: 'init',
    });
    const repo = new AgentInstanceRepository(db);
    const channel = mergedTerminalChannel(
      external,
      repo,
      new RuntimeSupervisor(repo, mkdtempSync(join(tmpdir(), 'weave-ch-'))),
    );
    const spawn = (id: string, sessionId: string, startedAt: string) => {
      repo.create({
        id,
        projectId: project.id,
        harness: 'claude',
        executionMode: 'headless',
        workingDirectory: '/w',
        command: 'claude',
      });
      repo.bindSession(id, sessionId);
      repo.markStarting(id, 'host', 1000);
      db.prepare('UPDATE agent_instances SET started_at = ? WHERE id = ?').run(startedAt, id);
      repo.markRunning(id);
    };
    return { db, repo, channel, spawn };
  };

  it('没有活实例 = null（不猜）', () => {
    const { channel } = setup();
    expect(channel.paneOfSession?.('sess')).toBeNull();
  });

  it('绑定的活 headless 实例即会话自己的 pane', () => {
    const { channel, spawn } = setup();
    spawn('wvi-a', 'sess', '2026-12-01T00:00:00.000Z');
    expect(channel.paneOfSession?.('sess')).toBe('wvi-a');
    expect(channel.paneOfSession?.('other')).toBeNull();
  });

  it('同会话多开取后到者（与挤掉闸同一裁决）', () => {
    const { channel, spawn } = setup();
    spawn('wvi-old', 'sess', '2026-12-01T00:00:00.000Z');
    spawn('wvi-new', 'sess', '2026-12-01T00:10:00.000Z');
    expect(channel.paneOfSession?.('sess')).toBe('wvi-new');
  });

  it('已退出的实例不算', () => {
    const { channel, repo, spawn } = setup();
    spawn('wvi-a', 'sess', '2026-12-01T00:00:00.000Z');
    repo.markExited('wvi-a', 0);
    expect(channel.paneOfSession?.('sess')).toBeNull();
  });
});
