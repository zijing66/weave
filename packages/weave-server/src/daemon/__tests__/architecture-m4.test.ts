import { describe, it, expect, afterEach } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ArchitectureService } from '../architecture/service.js';
import { DEFAULT_ARCHITECTURE_SETTINGS, type ArchitectureSettings } from '../settings/schema.js';
import { openDatabase } from '../../db/db.js';
import { ProjectRepository } from '../../repositories/projects.js';
import { readWorktreeRegistry, upsertWorktreeEntry, removeWorktreeEntry } from '../worktree/registry.js';
import { openArchitectureDatabase } from '../architecture/persistence/database.js';
import { hooksRoot } from '../../hooks/mirror.js';
import { tsProviderRoot, withTsProvider } from './provider-fixture.js';

const dirs: string[] = [];
const cleanups: Array<() => void> = [];

function mk(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function write(root: string, rel: string, content: string): void {
  const file = path.join(root, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content, 'utf-8');
}

afterEach(() => {
  for (const fn of cleanups.splice(0)) {
    try {
      fn();
    } catch {
      /* ignore */
    }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

function fixture(): string {
  const root = mk('wai-m4-');
  write(root, 'package.json', JSON.stringify({ name: 'm4', version: '1.0.0' }));
  write(root, 'src/a.ts', "import { b } from './b.js';\nexport function alpha() { return b; }\n");
  write(root, 'src/b.ts', 'export const b = 1;\n');
  return root;
}

function settings(): ArchitectureSettings {
  return withTsProvider({
    ...DEFAULT_ARCHITECTURE_SETTINGS,
    cache: { ...DEFAULT_ARCHITECTURE_SETTINGS.cache },
    providers: { ...DEFAULT_ARCHITECTURE_SETTINGS.providers },
    semanticReview: { ...DEFAULT_ARCHITECTURE_SETTINGS.semanticReview },
    hookContext: { ...DEFAULT_ARCHITECTURE_SETTINGS.hookContext },
  });
}

function registerWorktree(hooksDir: string, projectId: number, sessionId: string, wtPath: string, branch: string): void {
  upsertWorktreeEntry(hooksDir, { sessionId, projectId, path: wtPath, branch, status: 'active', at: new Date().toISOString() });
}

function crashProviderDir(): string {
  const dir = mk('wai-m4-crash-provider-');
  write(
    dir,
    'package.json',
    JSON.stringify({
      name: '@weavecode/weave-provider-crash',
      version: '1.0.0',
      type: 'module',
      weave: {
        provider: {
          schemaVersion: 1,
          id: 'crash-provider',
          protocolVersion: 2,
          engines: { weave: '>=0.1.0 <1.0.0' },
          languages: ['typescript'],
          extensions: ['.ts'],
          transport: 'wai-jsonrpc',
          analysisLevel: 'static-semantic',
          capabilities: { features: ['symbols'], incremental: false, workspaceIsolation: true },
          entry: './provider.js',
        },
      },
    }),
  );
  write(dir, 'provider.js', 'process.exit(2);\n');
  return dir;
}

describe('M4 workspace overlay, compare, merge preview, cleanup', () => {
  it('indexes isolated workspace overlays, records changes, compares, previews merge conflicts, and reconciles cleanup', async () => {
    const dataDir = mk('wai-m4-data-');
    const prevData = process.env.WEAVE_DATA_DIR;
    process.env.WEAVE_DATA_DIR = dataDir;
    const hooksDir = hooksRoot();
    const mainDb = openDatabase(':memory:');
    const projects = new ProjectRepository(mainDb);
    const root = fixture();
    const projectId = projects.register({ path: root, name: 'm4', token: 'tok', source: 'init' }).id;
    const service = new ArchitectureService({ projects, getSettings: settings });
    cleanups.push(() => {
      service.close();
      mainDb.close();
      if (prevData === undefined) delete process.env.WEAVE_DATA_DIR;
      else process.env.WEAVE_DATA_DIR = prevData;
    });
    await service.indexAndWait(projectId);
    const baseline = await service.queries.status(projectId, { workspaceId: 'baseline', lazy: false });
    const baseSnapshot = ((baseline.index as Record<string, unknown>).activeSnapshotId as string) ?? null;
    expect(baseSnapshot).toBeTruthy();

    const wtA = path.join(root, '.weave', 'worktrees', 'wt-a');
    const wtB = path.join(root, '.weave', 'worktrees', 'wt-b');
    write(wtA, 'package.json', JSON.stringify({ name: 'm4', version: '1.0.0' }));
    write(wtA, 'src/a.ts', "import { b } from './b.js';\nexport function alpha() { return b; }\n");
    write(wtA, 'src/b.ts', 'export const b = 2;\nexport function gamma() { return b; }\n');
    write(wtA, 'src/new.ts', 'export function fresh() { return 1; }\n');
    write(wtB, 'package.json', JSON.stringify({ name: 'm4', version: '1.0.0' }));
    write(wtB, 'src/a.ts', "import { b } from './b.js';\nexport function alpha() { return b; }\n");
    write(wtB, 'src/b.ts', "import { alpha } from './a.js';\nexport const b = 3;\nexport function loop() { return alpha(); }\n");
    registerWorktree(hooksDir, projectId, 'pending-a', wtA, 'weave/session-wt-a');
    registerWorktree(hooksDir, projectId, 'sess-b', wtB, 'weave/session-wt-b');

    const listed = await service.workspaceOps.list(projectId, { lazy: false });
    const wsList = listed.workspaces as Array<Record<string, unknown>>;
    expect(wsList.map((w) => w.workspaceId)).toEqual(expect.arrayContaining(['baseline', 'wt:wt-a', 'wt:wt-b']));
    expect(wsList.find((w) => w.workspaceId === 'wt:wt-a')).toMatchObject({ sessionId: 'pending-a', path: '.weave/worktrees/wt-a' });

    // resolve by pending session id
    const detailBefore = await service.workspaceOps.detail(projectId, 'pending-a');
    expect((detailBefore.workspace as Record<string, unknown>).workspaceId).toBe('wt:wt-a');

    const buildA = await service.indexAndWait(projectId, 'incremental', 'wt:wt-a');
    expect(buildA.stats.filesParsed).toBeGreaterThanOrEqual(2);
    const buildB = await service.indexAndWait(projectId, 'incremental', 'wt:wt-b');
    expect(buildB.snapshotId).not.toBe(buildA.snapshotId);
    // baseline snapshot stays isolated
    const baselineAfter = await service.queries.status(projectId, { workspaceId: 'baseline', lazy: false });
    expect((baselineAfter.index as Record<string, unknown>).activeSnapshotId).toBe(baseSnapshot);

    const detail = await service.workspaceOps.detail(projectId, 'wt:wt-a');
    const changed = detail.changedFiles as Array<Record<string, unknown>>;
    expect(changed.some((c) => c.filePath === 'src/b.ts' && c.changeKind === 'modified')).toBe(true);
    expect(changed.some((c) => c.filePath === 'src/new.ts' && c.changeKind === 'added')).toBe(true);
    expect(detail.overlayStats).toMatchObject({ filesChanged: expect.any(Number), filesAdded: expect.any(Number) });

    const compare = await service.workspaceOps.compare(projectId, { a: { workspaceId: 'baseline' }, b: { workspaceId: 'wt:wt-a' } });
    const diff = compare.diff as Record<string, Record<string, unknown>>;
    expect((diff.files.modified as Array<Record<string, unknown>>).some((f) => f.filePath === 'src/b.ts')).toBe(true);
    expect((diff.files.added as Array<Record<string, unknown>>).some((f) => f.filePath === 'src/new.ts')).toBe(true);
    expect((diff.symbols.added as Array<Record<string, unknown>>).some((s) => s.name === 'fresh')).toBe(true);
    expect(diff.symbols.added).toEqual(
      [...(diff.symbols.added as Array<{ key: string }>)].sort((x, y) => x.key.localeCompare(y.key)),
    );
    expect(compare.identityQuality).toMatchObject({ a: expect.any(Object), b: expect.any(Object), uncertain: expect.any(Boolean) });
    expect(compare.diff).toMatchObject({ rules: expect.any(Object), coverage: expect.any(Object) });

    const preview = await service.workspaceOps.mergePreview(projectId, {
      target: { workspaceId: 'wt:wt-a' },
      source: { workspaceId: 'wt:wt-b' },
    });
    const risks = preview.mergedRisks as Array<Record<string, unknown>>;
    expect(risks.some((r) => r.kind === 'module-conflict' && String(r.description).includes('src/b.ts'))).toBe(true);
    expect(risks.some((r) => r.kind === 'cycle')).toBe(true);
    expect(preview).toMatchObject({ target: expect.any(Object), source: expect.any(Object), truncated: expect.any(Boolean) });

    // claimed session id reuses the same workspace identity; path move keeps identity
    removeWorktreeEntry(hooksDir, 'pending-a');
    registerWorktree(hooksDir, projectId, 'real-a', wtA, 'weave/session-wt-a');
    const claimed = await service.workspaceOps.list(projectId, { lazy: false });
    expect((claimed.workspaces as Array<Record<string, unknown>>).find((w) => w.workspaceId === 'wt:wt-a')).toMatchObject({
      sessionId: 'real-a',
    });
    // manual directory deletion + registry removal cleans orphan workspace and snapshots
    removeWorktreeEntry(hooksDir, 'real-a');
    rmSync(wtA, { recursive: true, force: true });
    const cleaned = await service.workspaceOps.list(projectId, { lazy: false });
    expect((cleaned.workspaces as Array<Record<string, unknown>>).some((w) => w.workspaceId === 'wt:wt-a')).toBe(false);
    const afterClean = await service.workspaceOps.detail(projectId, 'wt:wt-a').catch((e) => e);
    expect(afterClean).toMatchObject({ code: 'workspace-not-in-project', status: 404 });
    expect(readWorktreeRegistry(hooksDir)['sess-b']).toBeTruthy();
    const verify = openArchitectureDatabase(path.join(root, '.weave', 'architecture', 'cache', 'architecture.sqlite'));
    const changesLeft = verify.db.prepare("SELECT COUNT(*) AS n FROM workspace_changes WHERE workspace_id = 'wt:wt-a'").get() as { n: number };
    const snapsLeft = verify.db.prepare("SELECT COUNT(*) AS n FROM index_snapshots WHERE workspace_id = 'wt:wt-a'").get() as { n: number };
    expect(Number(changesLeft.n)).toBe(0);
    expect(Number(snapsLeft.n)).toBe(0);
    verify.close();
  });

  it('keeps cleanup idempotent while list/detail/compare run concurrently', async () => {
    const dataDir = mk('wai-m4-race-data-');
    const prevData = process.env.WEAVE_DATA_DIR;
    process.env.WEAVE_DATA_DIR = dataDir;
    const hooksDir = hooksRoot();
    const mainDb = openDatabase(':memory:');
    const projects = new ProjectRepository(mainDb);
    const root = fixture();
    const projectId = projects.register({ path: root, name: 'm4r', token: 'tok', source: 'init' }).id;
    const service = new ArchitectureService({ projects, getSettings: settings });
    cleanups.push(() => {
      service.close();
      mainDb.close();
      if (prevData === undefined) delete process.env.WEAVE_DATA_DIR;
      else process.env.WEAVE_DATA_DIR = prevData;
    });
    const baseline = await service.indexAndWait(projectId, 'full');
    const wtA = path.join(root, '.weave', 'worktrees', 'race-a');
    const wtB = path.join(root, '.weave', 'worktrees', 'race-b');
    for (const [name, dir] of [['race-a', wtA], ['race-b', wtB]] as const) {
      write(dir, 'package.json', JSON.stringify({ name: 'm4', version: '1.0.0' }));
      write(dir, 'src/a.ts', "import { b } from './b.js';\nexport function alpha() { return b; }\n");
      write(dir, 'src/b.ts', `export const b = ${name === 'race-b' ? 3 : 1};\n`);
      registerWorktree(hooksDir, projectId, `sess-${name}`, dir, `weave/session-${name}`);
    }
    await service.workspaceOps.list(projectId, { lazy: false });
    await Promise.all([
      service.indexAndWait(projectId, 'incremental', 'wt:race-a'),
      service.indexAndWait(projectId, 'incremental', 'wt:race-b'),
    ]);
    removeWorktreeEntry(hooksDir, 'sess-race-a');
    rmSync(wtA, { recursive: true, force: true });
    const settled = await Promise.allSettled([
      service.workspaceOps.list(projectId, { lazy: false }),
      service.workspaceOps.detail(projectId, 'wt:race-a'),
      service.workspaceOps.compare(projectId, { a: { workspaceId: 'wt:race-a' }, b: { workspaceId: 'baseline' } }),
      service.workspaceOps.list(projectId, { lazy: false }),
    ]);
    for (const index of [0, 3]) {
      expect(settled[index]!.status).toBe('fulfilled');
      const listed = (settled[index] as PromiseFulfilledResult<Record<string, unknown>>).value;
      expect((listed.workspaces as Array<Record<string, unknown>>).some((w) => w.workspaceId === 'wt:race-b')).toBe(true);
      expect((listed.workspaces as Array<Record<string, unknown>>).some((w) => w.workspaceId === 'wt:race-a')).toBe(false);
    }
    expect(settled[1]!.status).toBe('rejected');
    expect((settled[1] as PromiseRejectedResult).reason).toMatchObject({ code: 'workspace-not-in-project', status: 404 });
    expect(settled[2]!.status).toBe('rejected');
    expect((settled[2] as PromiseRejectedResult).reason).toMatchObject({ code: 'workspace-not-in-project', status: 404 });
    const after = await service.workspaceOps.list(projectId, { lazy: false });
    expect((after.workspaces as Array<Record<string, unknown>>).some((w) => w.workspaceId === 'baseline')).toBe(true);
    const baselineStatus = await service.queries.status(projectId, { workspaceId: 'baseline', lazy: false });
    expect((baselineStatus.index as Record<string, unknown>).activeSnapshotId).toBe(baseline.snapshotId);
    const verify = openArchitectureDatabase(path.join(root, '.weave', 'architecture', 'cache', 'architecture.sqlite'));
    try {
      expect(Number((verify.db.prepare("SELECT COUNT(*) AS n FROM workspace_changes WHERE workspace_id = 'wt:race-a'").get() as { n: number }).n)).toBe(0);
      expect(Number((verify.db.prepare("SELECT COUNT(*) AS n FROM workspace_changes WHERE workspace_id = 'wt:race-b'").get() as { n: number }).n)).toBeGreaterThan(0);
    } finally {
      verify.close();
    }
  });

  it('isolates a crashing provider across concurrent worktree builds and cleans up', async () => {
    const dataDir = mk('wai-m4-crash-data-');
    const prevData = process.env.WEAVE_DATA_DIR;
    process.env.WEAVE_DATA_DIR = dataDir;
    const hooksDir = hooksRoot();
    const mainDb = openDatabase(':memory:');
    const projects = new ProjectRepository(mainDb);
    const root = fixture();
    const providerDir = crashProviderDir();
    const projectId = projects.register({ path: root, name: 'm4crash', token: 'tok', source: 'init' }).id;
    const baseSettings = settings();
    const crashSettings: ArchitectureSettings = {
      ...baseSettings,
      providers: {
        ...baseSettings.providers,
        extraPaths: [providerDir, tsProviderRoot],
      },
    };
    const service = new ArchitectureService({ projects, getSettings: () => crashSettings });
    cleanups.push(() => {
      service.close();
      mainDb.close();
      if (prevData === undefined) delete process.env.WEAVE_DATA_DIR;
      else process.env.WEAVE_DATA_DIR = prevData;
    });
    await service.indexAndWait(projectId, 'full');
    const wtA = path.join(root, '.weave', 'worktrees', 'crash-a');
    const wtB = path.join(root, '.weave', 'worktrees', 'crash-b');
    write(wtA, 'package.json', JSON.stringify({ name: 'm4', version: '1.0.0' }));
    write(wtA, 'src/a.ts', "import { b } from './b.js';\nexport const a = b + 1;\n");
    write(wtA, 'src/b.ts', 'export const b = 1;\n');
    write(wtB, 'package.json', JSON.stringify({ name: 'm4', version: '1.0.0' }));
    write(wtB, 'src/a.ts', "import { b } from './b.js';\nexport const a = b + 2;\n");
    write(wtB, 'src/b.ts', 'export const b = 2;\n');
    registerWorktree(hooksDir, projectId, 'sess-crash-a', wtA, 'weave/session-crash-a');
    registerWorktree(hooksDir, projectId, 'sess-crash-b', wtB, 'weave/session-crash-b');
    await service.workspaceOps.list(projectId, { lazy: false });
    const [buildA, buildB] = await Promise.all([
      service.indexAndWait(projectId, 'full', 'wt:crash-a'),
      service.indexAndWait(projectId, 'full', 'wt:crash-b'),
    ]);
    expect(buildA.snapshotId).not.toBe(buildB.snapshotId);
    const cachePath = path.join(root, '.weave', 'architecture', 'cache', 'architecture.sqlite');
    const verify = openArchitectureDatabase(cachePath);
    try {
      for (const snapshotId of [buildA.snapshotId, buildB.snapshotId]) {
        const providers = verify.db
          .prepare('SELECT DISTINCT provider_id FROM evidence WHERE snapshot_id = ?')
          .all(snapshotId) as Array<{ provider_id: string }>;
        expect(providers.map((p) => p.provider_id)).not.toContain('builtin-basic');
        const files = verify.db
          .prepare("SELECT COUNT(*) AS n FROM snapshot_files WHERE snapshot_id = ? AND file_status = 'present'")
          .get(snapshotId) as { n: number };
        expect(Number(files.n)).toBeGreaterThan(0);
      }
    } finally {
      verify.close();
    }
  });

  it('builds multiple workspaces concurrently without cross-contamination and recovers building/running rows after restart', async () => {
    const dataDir = mk('wai-m4-conc-data-');
    const prevData = process.env.WEAVE_DATA_DIR;
    process.env.WEAVE_DATA_DIR = dataDir;
    const hooksDir = hooksRoot();
    const mainDb = openDatabase(':memory:');
    const projects = new ProjectRepository(mainDb);
    const root = fixture();
    const projectId = projects.register({ path: root, name: 'm4c', token: 'tok', source: 'init' }).id;
    let service = new ArchitectureService({ projects, getSettings: settings });
    cleanups.push(() => {
      service.close();
      mainDb.close();
      if (prevData === undefined) delete process.env.WEAVE_DATA_DIR;
      else process.env.WEAVE_DATA_DIR = prevData;
    });
    await service.indexAndWait(projectId);
    const dirs: Array<{ name: string; file: string; content: string }> = [
      { name: 'wt-c1', file: 'src/one.ts', content: 'export const one = 1;' },
      { name: 'wt-c2', file: 'src/two.ts', content: 'export const two = 2;' },
      { name: 'wt-c3', file: 'src/three.ts', content: 'export const three = 3;' },
    ];
    for (const d of dirs) {
      const wt = path.join(root, '.weave', 'worktrees', d.name);
      write(wt, 'package.json', JSON.stringify({ name: 'm4', version: '1.0.0' }));
      write(wt, 'src/a.ts', "import { b } from './b.js';\nexport function alpha() { return b; }\n");
      write(wt, 'src/b.ts', 'export const b = 1;\n');
      write(wt, d.file, d.content);
      registerWorktree(hooksDir, projectId, `sess-${d.name}`, wt, `weave/session-${d.name}`);
    }
    await service.workspaceOps.list(projectId, { lazy: false });
    const results = await Promise.all(
      dirs.map((d) => service.indexAndWait(projectId, 'incremental', `wt:${d.name}`)),
    );
    expect(new Set(results.map((r) => r.snapshotId)).size).toBe(3);
    for (let i = 0; i < dirs.length; i += 1) {
      const detail = await service.workspaceOps.detail(projectId, `wt:${dirs[i]!.name}`);
      const changed = detail.changedFiles as Array<Record<string, unknown>>;
      expect(changed.some((c) => c.filePath === dirs[i]!.file && c.changeKind === 'added')).toBe(true);
      expect(changed.some((c) => c.filePath === dirs[i]!.file && c.changeKind === 'modified')).toBe(false);
      const listed = await service.workspaceOps.list(projectId, { lazy: false });
      const ws = (listed.workspaces as Array<Record<string, unknown>>).find((w) => w.workspaceId === `wt:${dirs[i]!.name}`);
      expect(ws?.activeSnapshotId).toBe(results[i]!.snapshotId);
    }
    const baseStatus = await service.queries.status(projectId, { workspaceId: 'baseline', lazy: false });
    const baseSnap = (baseStatus.index as Record<string, unknown>).activeSnapshotId;
    const cachePath = path.join(root, '.weave', 'architecture', 'cache', 'architecture.sqlite');
    const now = new Date().toISOString();
    const opened = openArchitectureDatabase(cachePath);
    opened.db
      .prepare(
        `INSERT INTO index_snapshots
           (snapshot_id, workspace_id, project_id, manifest_hash, provider_set_hash, config_hash, index_version, status, created_at)
         VALUES ('snap-restart-interrupted', 'wt:wt-c1', ?, ?, 'p', 'c', 1, 'building', ?)`,
      )
      .run(projectId, 'f'.repeat(64), now);
    opened.db
      .prepare(
        `INSERT INTO semantic_review_jobs
           (job_id, project_id, workspace_id, snapshot_id, status, targets_json, cache_key, prompt_version, created_at)
         VALUES ('job-restart', ?, 'baseline', ?, 'running', '{}', ?, 'v1', ?)`,
      )
      .run(projectId, String(baseSnap), 'a'.repeat(64), now);
    opened.close();
    service.close();
    service = new ArchitectureService({ projects, getSettings: settings });
    await service.recoverOnBoot();
    const baseAfter = await service.queries.status(projectId, { workspaceId: 'baseline', lazy: false });
    expect((baseAfter.index as Record<string, unknown>).activeSnapshotId).toBe(baseSnap);
    const wtAfter = await service.workspaceOps.detail(projectId, 'wt:wt-c1');
    expect((wtAfter.workspace as Record<string, unknown>).activeSnapshotId).toBe(results[0]!.snapshotId);
    const verify = openArchitectureDatabase(cachePath);
    const snap = verify.db.prepare("SELECT status, failure_reason FROM index_snapshots WHERE snapshot_id = 'snap-restart-interrupted'").get() as Record<string, unknown>;
    expect(snap).toMatchObject({ status: 'failed', failure_reason: 'daemon-restart' });
    const job = verify.db.prepare("SELECT status, error FROM semantic_review_jobs WHERE job_id = 'job-restart'").get() as Record<string, unknown>;
    expect(job).toMatchObject({ status: 'failed', error: 'restart-interrupted' });
    const changes = verify.db.prepare('SELECT COUNT(*) AS n FROM workspace_changes WHERE snapshot_id = ?').get(results[0]!.snapshotId) as { n: number };
    expect(Number(changes.n)).toBeGreaterThan(0);
    verify.close();
    const recoveryState = `${cachePath}.recovery.json`;
    expect(existsSync(recoveryState)).toBe(true);
    expect(JSON.parse(readFileSync(recoveryState, 'utf8')) as Record<string, unknown>).toMatchObject({ version: 1 });
  });

  it('health metrics expose formulaVersion, evidence and honest N/A metrics', async () => {
    const mainDb = openDatabase(':memory:');
    const projects = new ProjectRepository(mainDb);
    const root = fixture();
    const projectId = projects.register({ path: root, name: 'm4h', token: 'tok', source: 'init' }).id;
    const service = new ArchitectureService({ projects, getSettings: settings });
    cleanups.push(() => {
      service.close();
      mainDb.close();
    });
    await service.indexAndWait(projectId);
    const health = await service.workspaceOps.health(projectId);
    const metrics = health.metrics as Array<Record<string, unknown>>;
    expect(metrics.length).toBeGreaterThan(0);
    expect(metrics.every((m) => typeof m.formulaVersion === 'string')).toBe(true);
    expect(metrics.find((m) => m.id === 'forbidden-dependency')).toMatchObject({ status: 'na', value: null });
    expect(metrics.every((m) => typeof m.family === 'string' && typeof m.coverage === 'object')).toBe(true);
    expect(metrics.find((m) => m.id === 'test-health')).toMatchObject({ status: 'na' });
    expect(metrics.find((m) => m.id === 'knowledge-staleness')).toMatchObject({ status: 'ok', value: 0 });
    const overview = await service.queries.overview(projectId, { lazy: false });
    expect(overview.health).toMatchObject({
      cycleCount: 0,
      violationCount: 0,
      criticalViolations: 0,
      staleKnowledge: 0,
      approvedModules: 0,
      approvedRules: 0,
    });
  });
});
