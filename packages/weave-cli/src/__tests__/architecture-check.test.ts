import { describe, it, expect, vi, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  registerProject,
  KnowledgeService,
  openDatabase,
  getDbPath,
  setDaemonSettingsDb,
  writeDaemonSettings,
  DEFAULT_DAEMON_SETTINGS,
  DEFAULT_ARCHITECTURE_SETTINGS,
  ProjectRepository,
} from '@weavecode/server';
import { archCheckCommand } from '../commands/architecture/check.js';
import { archHookCommand, installArchHook, preCommitHookPath, uninstallArchHook } from '../commands/architecture/hook.js';
import { indexCommand } from '../commands/architecture/index-cmd.js';
import type { CommandContext } from '../parser.js';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const dirs: string[] = [];
function mk(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

async function run(action: typeof archCheckCommand.action, flags: Record<string, unknown>) {
  const logs: string[] = [];
  const errors: string[] = [];
  const logSpy = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => logs.push(a.map(String).join(' ')));
  const errSpy = vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => errors.push(a.map(String).join(' ')));
  const prev = process.exitCode;
  process.exitCode = 0;
  try {
    await action!({ flags, positional: [], raw: [], commandPath: ['arch', 'check'] } as CommandContext);
  } finally {
    logSpy.mockRestore();
    errSpy.mockRestore();
  }
  const code = process.exitCode as number;
  process.exitCode = prev;
  return { logs, errors, code };
}

describe('weave arch check and hook', () => {
  it('exits 1 on approved violation and 0 when clean', async () => {
    const prevData = process.env.WEAVE_DATA_DIR;
    process.env.WEAVE_DATA_DIR = mk('weave-arch-check-data-');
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
      const root = mk('weave-arch-check-proj-');
      writeFileSync(path.join(root, 'README.md'), '# x\n\n## Architecture\n\n- **架构规则**：不得引用 forbidden-pkg。\n');
      mkdirSync(path.join(root, 'src'), { recursive: true });
      writeFileSync(path.join(root, 'src', 'a.ts'), "import 'forbidden-pkg';\nexport const a = 1;\n");
      const project = registerProject(root, 'init');
      const indexed = await run(indexCommand.action, { project: root, json: true, mode: 'incremental' });
      expect(indexed.code).toBe(0);
      {
        const knowledge = new KnowledgeService(root, project.id);
        const t = '2026-12-22T00:00:00.000Z';
        const docRef = { file: 'README.md', section: '## Architecture', quote: '不得引用 forbidden-pkg' };
        const rule = {
          schemaVersion: 1,
          id: 'bad.import',
          name: 'no forbidden import',
          description: 'forbid',
          severity: 'error',
          enforcement: 'mandatory',
          minimumEvidenceLevel: 'syntax',
          mode: 'deterministic',
          status: 'approved',
          scope: ['src/**'],
          condition: { kind: 'import-boundary', importers: ['src/**'], forbiddenTargets: ['forbidden-pkg'] },
          docRefs: [docRef],
          revision: 1,
          createdAt: t,
          updatedAt: t,
        };
        const created = await knowledge.createProposal({
          kind: 'rule',
          title: rule.name,
          summary: rule.description,
          proposedValue: rule as unknown as Record<string, unknown>,
          rationale: 'r',
          docRefs: [docRef],
        });
        await knowledge.decideProposal(created.proposal.id, { decision: 'accept', etag: created.etag, actor: { authType: 'local-token' } });
        const fail = await run(archCheckCommand.action, { project: root, json: true });
        expect(fail.code).toBe(1);
        const body = JSON.parse(fail.logs.join('\n')) as { violations: Array<Record<string, unknown>> };
        expect(body.violations.some((v) => v.ruleId === 'bad.import')).toBe(true);

        writeFileSync(path.join(root, 'src', 'a.ts'), 'export const a = 1;\n');
        const clean = await run(indexCommand.action, { project: root, json: true, mode: 'full' });
        expect(clean.code).toBe(0);
        const pass = await run(archCheckCommand.action, { project: root, json: true });
        expect(pass.code).toBe(0);
        expect(JSON.parse(pass.logs.join('\n')).violations).toEqual([]);
        const auditDb = new DatabaseSync(path.join(root, '.weave', 'architecture', 'cache', 'architecture.sqlite'));
        const cliRows = auditDb
          .prepare("SELECT trigger, scope_kind, blocked, violation_count FROM audit_checks WHERE project_id = ? ORDER BY rowid ASC")
          .all(project.id) as Array<Record<string, unknown>>;
        expect(cliRows).toEqual([
          { trigger: 'cli', scope_kind: 'full', blocked: 1, violation_count: 1 },
          { trigger: 'cli', scope_kind: 'full', blocked: 0, violation_count: 0 },
        ]);
        const auditViolations = auditDb.prepare('SELECT COUNT(*) AS n FROM audit_check_violations').get() as { n: number };
        expect(Number(auditViolations.n)).toBe(1);
        auditDb.close();
        writeFileSync(path.join(root, 'src', 'a.ts'), "import 'forbidden-pkg';\nexport const a = 1;\n");
        await run(indexCommand.action, { project: root, json: true, mode: 'full' });
        process.env.WEAVE_ARCH_HOOK = '1';
        const hookFail = await run(archCheckCommand.action, { project: root, json: true });
        delete process.env.WEAVE_ARCH_HOOK;
        expect(hookFail.code).toBe(1);
        const hookDb = new DatabaseSync(path.join(root, '.weave', 'architecture', 'cache', 'architecture.sqlite'));
        const hookRow = hookDb
          .prepare('SELECT trigger, blocked FROM audit_checks WHERE project_id = ? ORDER BY rowid DESC LIMIT 1')
          .get(project.id) as Record<string, unknown>;
        expect(hookRow).toEqual({ trigger: 'hook', blocked: 1 });
        hookDb.close();
        void ProjectRepository;
      }
    } finally {
      setDaemonSettingsDb(null);
      db.close();
      if (prevData === undefined) delete process.env.WEAVE_DATA_DIR;
      else process.env.WEAVE_DATA_DIR = prevData;
    }
  });

  it('detects stale index, reindexes before check, supports --base, and rejects unknown rules', async () => {
    const prevData = process.env.WEAVE_DATA_DIR;
    process.env.WEAVE_DATA_DIR = mk('weave-arch-stale-data-');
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
      const root = mk('weave-arch-stale-proj-');
      writeFileSync(path.join(root, 'README.md'), '# x\n\n## Architecture\n\n- **架构规则**：不得引用 forbidden-pkg。\n');
      writeFileSync(path.join(root, 'tsconfig.json'), '{"compilerOptions":{"target":"ES2022","module":"ESNext"}}\n');
      writeFileSync(path.join(root, '.gitignore'), '.weave/\n');
      mkdirSync(path.join(root, 'src'), { recursive: true });
      writeFileSync(path.join(root, 'src', 'a.ts'), 'export const a = 1;\n');
      const git = (args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
      git(['init']);
      git(['config', 'user.email', 'test@example.com']);
      git(['config', 'user.name', 'test']);
      git(['add', '.']);
      git(['commit', '-m', 'init']);
      const baseSha = git(['rev-parse', 'HEAD']);

      const project = registerProject(root, 'init');
      const indexed = await run(indexCommand.action, { project: root, json: true, mode: 'incremental' });
      expect(indexed.code).toBe(0);

      const knowledge = new KnowledgeService(root, project.id);
      const t = '2026-12-22T00:00:00.000Z';
      const docRef = { file: 'README.md', section: '## Architecture', quote: '不得引用 forbidden-pkg' };
      const rule = {
        schemaVersion: 1,
        id: 'bad.import',
        name: 'no forbidden import',
        description: 'forbid',
        severity: 'error',
        enforcement: 'mandatory',
        minimumEvidenceLevel: 'syntax',
        mode: 'deterministic',
        status: 'approved',
        scope: ['src/**'],
        condition: { kind: 'import-boundary', importers: ['src/**'], forbiddenTargets: ['forbidden-pkg'] },
        docRefs: [docRef],
        revision: 1,
        createdAt: t,
        updatedAt: t,
      };
      const created = await knowledge.createProposal({
        kind: 'rule',
        title: rule.name,
        summary: rule.description,
        proposedValue: rule as unknown as Record<string, unknown>,
        rationale: 'r',
        docRefs: [docRef],
      });
      await knowledge.decideProposal(created.proposal.id, { decision: 'accept', etag: created.etag, actor: { authType: 'local-token' } });

      writeFileSync(path.join(root, 'src', 'a.ts'), "import 'forbidden-pkg';\nexport const a = 1;\n");
      const stale = await run(archCheckCommand.action, {
        project: root,
        json: true,
        changed: true,
        requireFresh: true,
      });
      expect(stale.code).toBe(1);
      const staleBody = JSON.parse(stale.logs.join('\n')) as {
        freshness?: { state: string };
        violations: unknown[];
      };
      expect(staleBody.freshness?.state).toBe('stale');
      expect(staleBody.violations).toEqual([]);

      const healed = await run(archCheckCommand.action, {
        project: root,
        json: true,
        changed: true,
        requireFresh: true,
        reindex: true,
      });
      expect(healed.code).toBe(1);
      const healedBody = JSON.parse(healed.logs.join('\n')) as {
        freshness?: { state: string };
        violations: Array<{ ruleId: string }>;
      };
      expect(healedBody.freshness?.state).toBe('fresh');
      expect(healedBody.violations.some((v) => v.ruleId === 'bad.import')).toBe(true);

      git(['add', 'src/a.ts']);
      git(['commit', '-m', 'violation']);
      const based = await run(archCheckCommand.action, {
        project: root,
        json: true,
        base: baseSha,
        requireFresh: true,
      });
      expect(based.code).toBe(1);
      const basedBody = JSON.parse(based.logs.join('\n')) as { violations: Array<{ ruleId: string }> };
      expect(basedBody.violations.some((v) => v.ruleId === 'bad.import')).toBe(true);

      const unknown = await run(archCheckCommand.action, { project: root, json: true, rule: 'does.not.exist' });
      expect(unknown.code).toBe(1);
      expect(unknown.errors.length).toBeGreaterThan(0);
    } finally {
      setDaemonSettingsDb(null);
      db.close();
      if (prevData === undefined) delete process.env.WEAVE_DATA_DIR;
      else process.env.WEAVE_DATA_DIR = prevData;
    }
  }, 60_000);

  it('installs and uninstalls hook block idempotently without losing existing hook content', () => {
    const root = mk('weave-arch-hook-');
    execFileSync('git', ['init'], { cwd: root, stdio: 'ignore' });
    const hookPath = preCommitHookPath(root);
    mkdirSync(path.dirname(hookPath), { recursive: true });
    writeFileSync(hookPath, '#!/bin/sh\necho user-hook\n', 'utf8');
    const first = installArchHook(root);
    expect(first.changed).toBe(true);
    const second = installArchHook(root);
    expect(second.changed).toBe(false);
    const content = readFileSync(hookPath, 'utf8');
    expect(content).toContain('echo user-hook');
    expect(content).toContain('weave-arch-hook:start');
    expect(content.split('weave-arch-hook:start').length).toBe(2);
    const removed = uninstallArchHook(root);
    expect(removed.changed).toBe(true);
    expect(removed.removed).toBe(false);
    expect(readFileSync(hookPath, 'utf8')).toContain('echo user-hook');
    expect(readFileSync(hookPath, 'utf8')).not.toContain('weave-arch-hook:start');
    expect(archHookCommand.subcommands?.map((c) => c.name)).toEqual(['install', 'uninstall']);
    void existsSync;
  });
});
