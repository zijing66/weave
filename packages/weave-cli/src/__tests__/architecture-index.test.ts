import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  registerProject,
  openDatabase,
  getDbPath,
  setDaemonSettingsDb,
  writeDaemonSettings,
  DEFAULT_DAEMON_SETTINGS,
  DEFAULT_ARCHITECTURE_SETTINGS,
} from '@weavecode/server';
import { indexCommand } from '../commands/architecture/index-cmd.js';
import { archStatusCommand } from '../commands/architecture/status.js';
import { reindexCommand } from '../commands/architecture/reindex.js';
import { archChangeContextCommand, archExploreCommand, archImpactCommand } from '../commands/architecture/explore.js';
import { archCommand } from '../commands/architecture/index.js';
import type { CommandContext } from '../parser.js';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const dirs: string[] = [];
function mk(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function run(
  action: typeof indexCommand.action,
  flags: Record<string, unknown>,
): Promise<{ logs: string[]; errors: string[]; code: number }> {
  const logs: string[] = [];
  const errors: string[] = [];
  const logSpy = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => logs.push(a.map(String).join(' ')));
  const errSpy = vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => errors.push(a.map(String).join(' ')));
  const prev = process.exitCode;
  process.exitCode = 0;
  try {
    await action!({
      flags,
      positional: [],
      raw: [],
      commandPath: ['arch', 'index'],
    } as CommandContext);
  } finally {
    logSpy.mockRestore();
    errSpy.mockRestore();
  }
  const code = process.exitCode as number;
  process.exitCode = prev;
  return { logs, errors, code };
}

describe('weave arch index/status/reindex', () => {
  it('are registered under arch', () => {
    expect(archCommand.subcommands?.map((s) => s.name)).toEqual(
      expect.arrayContaining(['baseline', 'index', 'status', 'reindex', 'explore', 'impact', 'change-context']),
    );
  });

  it('indexes a registered project, reports status, and supports full reindex without daemon', async () => {
    const prevData = process.env.WEAVE_DATA_DIR;
    const dataDir = mk('weave-arch-cli-data-');
    process.env.WEAVE_DATA_DIR = dataDir;
    const db = openDatabase(getDbPath());
    setDaemonSettingsDb(db);
    try {
      await writeDaemonSettings({
        ...DEFAULT_DAEMON_SETTINGS,
        architecture: {
          ...DEFAULT_ARCHITECTURE_SETTINGS,
          providers: {
            ...DEFAULT_ARCHITECTURE_SETTINGS.providers,
            extraPaths: [path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../packages/weave-provider-typescript')],
          },
        },
      });
      const root = mk('weave-arch-cli-proj-');
      mkdirSync(path.join(root, 'src'), { recursive: true });
      writeFileSync(path.join(root, 'tsconfig.json'), '{"compilerOptions":{"target":"ES2022","module":"ESNext"}}\n');
      writeFileSync(path.join(root, 'src', 'a.ts'), 'export function alpha() { return 1; }\n');
      const registered = registerProject(root, 'init');

      const noCache = await run(archStatusCommand.action, { project: root, json: true });
      expect(noCache.code).toBe(0);
      expect(JSON.parse(noCache.logs.join('\n'))).toEqual({ status: 'not-indexed' });

      const indexed = await run(indexCommand.action, { project: root, json: true, mode: 'incremental' });
      expect(indexed.code).toBe(0);
      const body = JSON.parse(indexed.logs.join('\n')) as Record<string, unknown>;
      expect(body.status).toBe('ready');
      expect((body.counts as Record<string, number>).filesParsed).toBe(1);
      expect(body.providerSet).toEqual(expect.arrayContaining(['typescript', 'builtin-document']));
      expect(existsSync(path.join(root, '.weave/architecture/cache/architecture.sqlite'))).toBe(true);

      const status = await run(archStatusCommand.action, { project: root, json: true });
      const statusBody = JSON.parse(status.logs.join('\n')) as { index: Record<string, unknown>; projectId: number };
      expect(statusBody.projectId).toBe(registered.id);
      expect(statusBody.index.state).toBe('ready');

      const explored = await run(archExploreCommand.action, { project: root, json: true, query: 'alpha' });
      expect(explored.code).toBe(0);
      const exploredBody = JSON.parse(explored.logs.join('\n')) as { symbols?: Array<{ name: string }> };
      expect(exploredBody.symbols?.some((s) => s.name === 'alpha')).toBe(true);

      const impacted = await run(archImpactCommand.action, { project: root, json: true, files: 'src/a.ts' });
      expect(impacted.code).toBe(0);
      const impactedBody = JSON.parse(impacted.logs.join('\n')) as { direct?: Array<{ ref: string }> };
      expect(impactedBody.direct?.some((n) => n.ref === 'src/a.ts')).toBe(true);

      const context = await run(archChangeContextCommand.action, { project: root, json: true, files: 'src/a.ts' });
      expect(context.code).toBe(0);
      expect(JSON.parse(context.logs.join('\n'))).toMatchObject({ snapshotId: expect.any(String) });

      const full = await run(reindexCommand.action, { project: root, json: true, full: true });
      expect(full.code).toBe(0);
      const fullBody = JSON.parse(full.logs.join('\n')) as { counts: Record<string, number> };
      expect(fullBody.counts.filesParsed).toBe(1);
    } finally {
      setDaemonSettingsDb(null);
      db.close();
      if (prevData === undefined) delete process.env.WEAVE_DATA_DIR;
      else process.env.WEAVE_DATA_DIR = prevData;
    }
  });

  it('fails with project-not-registered when the project was never registered', async () => {
    const prevData = process.env.WEAVE_DATA_DIR;
    process.env.WEAVE_DATA_DIR = mk('weave-arch-cli-data-');
    try {
      const root = mk('weave-arch-cli-unreg-');
      const res = await run(indexCommand.action, { project: root, json: true });
      expect(res.code).toBe(1);
      expect(res.errors.join('\n')).toContain('未注册');
      expect(existsSync(path.join(root, '.weave/architecture/cache'))).toBe(false);
    } finally {
      if (prevData === undefined) delete process.env.WEAVE_DATA_DIR;
      else process.env.WEAVE_DATA_DIR = prevData;
    }
  });
});
