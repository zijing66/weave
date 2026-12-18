import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, mkdir, rm, stat, readFile, writeFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase } from '../../db/db.js';
import { LibraryRepository } from '../../repositories/libraries.js';
import { ProjectRepository } from '../../repositories/projects.js';
import { OrchestrationRepository } from '../../repositories/orchestrations.js';
import { RpgRoleRepository } from '../../rpg/roles.js';
import { installForm } from '@weavecode/harness';
import { builtinMarketDir } from '../../market/builtin.js';
import {
  DEFAULT_USER_SKILLS,
  runStartupLifecycle,
  type StartupLifecycleDeps,
} from '../startup-lifecycle.js';

const exists = (p: string): Promise<boolean> => stat(p).then(() => true, () => false);

describe('启动生命周期（startup-lifecycle）', () => {
  let db: DatabaseSync;
  let dataDir: string;
  let home: string;
  let backfill: ReturnType<typeof vi.fn>;
  let deps: StartupLifecycleDeps;

  beforeEach(async () => {
    db = openDatabase(':memory:');
    dataDir = await mkdtemp(path.join(tmpdir(), 'weave-lifecycle-data-'));
    home = await mkdtemp(path.join(tmpdir(), 'weave-lifecycle-home-'));
    backfill = vi.fn(async () => 0);
    deps = {
      db,
      libraries: new LibraryRepository(db, dataDir),
      projects: new ProjectRepository(db),
      roles: new RpgRoleRepository(db),
      orchestrations: new OrchestrationRepository(db),
      hookEvents: { backfillPromptHash: backfill, listBySession: () => [] },
      sessions: { sessionsWithoutVisualRef: () => [], setVisualRef: () => {} },
      home,
      skipScaffold: true,
      log: () => {},
    };
  });

  afterEach(async () => {
    db.close();
    await rm(dataDir, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  });

  const skillTarget = (harnessRoot: string, name: string): string =>
    path.join(home, harnessRoot, 'skills', name);

  it('首次启动：落地内置仓、按 targets 装默认用户级 skill、写版本戳、触发 hash 回填', async () => {
    await runStartupLifecycle(deps);
    expect(await exists(builtinMarketDir(dataDir))).toBe(true);
    for (const name of DEFAULT_USER_SKILLS) {
      expect(await exists(skillTarget('.claude', name)), `claude ${name}`).toBe(true);
      expect(await exists(skillTarget('.agents', name)), `codex ${name}`).toBe(true);
    }
    expect(await exists(skillTarget('.gemini/antigravity-cli', 'weave-relay'))).toBe(true);
    expect(await exists(skillTarget('.gemini/antigravity-cli', 'weave-notify'))).toBe(true);
    expect(await exists(skillTarget('.gemini/antigravity-cli', 'weave-launch'))).toBe(false);
    expect(await exists(skillTarget('.gemini/antigravity-cli', 'weave-user-guide'))).toBe(false);
    expect(await exists(skillTarget('.claude', 'weave-orchestration'))).toBe(false);
    expect(await exists(skillTarget('.claude', 'weave-plugin-creator'))).toBe(false);
    expect(await exists(skillTarget('.claude', 'weave-pet-hatcher'))).toBe(false);
    const stamp = db
      .prepare("SELECT value FROM settings WHERE key = 'lifecycle.appliedVersion'")
      .get() as { value: string } | undefined;
    expect(stamp?.value).toMatch(/^\d+\.\d+\.\d+\|[0-9a-f]{16}$/);
    expect(backfill).toHaveBeenCalledTimes(1);
  });

  it('同版本再次启动不重跑升级任务（删掉的 skill 不补回）', async () => {
    await runStartupLifecycle(deps);
    const target = skillTarget('.claude', 'weave-relay');
    await rm(target, { recursive: true, force: true });
    await runStartupLifecycle(deps);
    expect(await exists(target)).toBe(false);
  });

  it('prompt hash 回填跑完记戳，后续启动不再重扫', async () => {
    await runStartupLifecycle(deps);
    await new Promise<void>((resolve) => setImmediate(resolve));
    await runStartupLifecycle(deps);
    expect(backfill).toHaveBeenCalledTimes(1);
  });

  it('版本升级后重跑：补回缺失的 skill，副本形态重铺为最新源', async () => {
    await runStartupLifecycle({ ...deps, version: '0.0.1' });
    const relay = skillTarget('.claude', 'weave-relay');
    await rm(relay, { recursive: true, force: true });
    const launch = skillTarget('.claude', 'weave-launch');
    await rm(launch, { recursive: true, force: true });
    await mkdir(launch, { recursive: true });
    await writeFile(path.join(launch, 'SKILL.md'), 'stale');
    await runStartupLifecycle({ ...deps, version: '0.0.2' });
    expect(await exists(path.join(relay, 'SKILL.md'))).toBe(true);
    expect(await readFile(path.join(launch, 'SKILL.md'), 'utf8')).not.toBe('stale');
    expect(await installForm(launch)).toBe('link');
  });

  it('已是指向源的活链接不动（用户自链的目标不被覆盖）', async () => {
    await runStartupLifecycle({ ...deps, version: '0.0.1' });
    const relay = skillTarget('.claude', 'weave-relay');
    await rm(relay, { recursive: true, force: true });
    const custom = path.join(home, 'custom-relay');
    await mkdir(custom, { recursive: true });
    await writeFile(path.join(custom, 'SKILL.md'), 'custom');
    await symlink(custom, relay, process.platform === 'win32' ? 'junction' : 'dir');
    await runStartupLifecycle({ ...deps, version: '0.0.2' });
    expect(await readFile(path.join(relay, 'SKILL.md'), 'utf8')).toBe('custom');
  });

  it('升级任务失败不前移版本戳，下次启动重试', async () => {
    const claudeDir = path.join(home, '.claude');
    await writeFile(claudeDir, 'blocked');
    await runStartupLifecycle(deps);
    expect(
      db.prepare("SELECT value FROM settings WHERE key = 'lifecycle.appliedVersion'").get(),
    ).toBeUndefined();
    expect(await exists(skillTarget('.agents', 'weave-relay'))).toBe(false);
    await rm(claudeDir, { force: true });
    await runStartupLifecycle(deps);
    expect(await exists(skillTarget('.claude', 'weave-relay'))).toBe(true);
    expect(
      db.prepare("SELECT value FROM settings WHERE key = 'lifecycle.appliedVersion'").get(),
    ).toBeDefined();
  });
});
