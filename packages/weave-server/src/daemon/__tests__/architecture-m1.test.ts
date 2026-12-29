import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { openDatabase } from '../../db/db.js';
import { ProjectRepository } from '../../repositories/projects.js';
import { ArchitectureService } from '../architecture/service.js';
import { openArchitectureCacheDatabase, openArchitectureDatabase } from '../architecture/persistence/database.js';
import { ArchitectureSnapshotStore } from '../architecture/persistence/snapshot-store.js';
import { ArchitectureAnalysisCache } from '../architecture/persistence/analysis-cache.js';
import { handleArchitectureRoutes } from '../routes/architecture/index.js';
import { runWithCallerScope } from '../caller-scope.js';
import { DEFAULT_ARCHITECTURE_SETTINGS, type ArchitectureSettings } from '../settings/schema.js';
import { mergeDefaults } from '../settings/normalize.js';
import { ArchitectureProjectLock } from '../architecture/lock.js';
import { withTsProvider } from './provider-fixture.js';
import {
  setDaemonSettingsDb,
  readDaemonSettings,
  writeDaemonSettings,
  DEFAULT_DAEMON_SETTINGS,
} from '../settings.js';
import type { WeaveServerDeps } from '../server.js';

function write(root: string, rel: string, content: string): void {
  const file = path.join(root, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content, 'utf-8');
}

async function callRoute(
  deps: WeaveServerDeps,
  method: string,
  urlPath: string,
  body?: unknown,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const req = Readable.from([Buffer.from(body === undefined ? '' : JSON.stringify(body))]) as unknown as IncomingMessage;
  req.method = method;
  let out: Record<string, unknown> = {};
  const res = {
    statusCode: 0,
    setHeader: () => undefined,
    writeHead: (code: number) => {
      res.statusCode = code;
    },
    end: (chunk?: unknown) => {
      out = typeof chunk === 'string' ? (JSON.parse(chunk) as Record<string, unknown>) : {};
    },
  };
  const url = new URL(urlPath, 'http://x');
  const handled = await handleArchitectureRoutes(
    req,
    res as unknown as ServerResponse,
    deps,
    url.pathname,
    url,
  );
  expect(handled).toBe(true);
  return { status: res.statusCode, body: out };
}

describe('architecture settings and persistence', () => {
  it('normalizes architecture settings defaults and bad values', () => {
    const defaults = mergeDefaults({});
    expect(defaults.architecture).toEqual(DEFAULT_ARCHITECTURE_SETTINGS);
    const merge = mergeDefaults({
      architecture: {
        enabled: false,
        cache: { location: 'global', analysisMaxBytes: 1024 },
        providers: { extraPaths: [' /a ', '/a', ''], extraPackages: ['p'], disabled: ['d'] },
        semanticReview: { enabled: true, maxFilesPerRun: 999 },
        hookContext: { enabled: true, maxChars: 50 },
      },
    });
    expect(merge.architecture).toMatchObject({
      enabled: false,
      cache: { location: 'global', analysisMaxBytes: 1024 },
      providers: { extraPaths: ['/a'], extraPackages: ['p'], disabled: ['d'] },
      semanticReview: { enabled: true, maxFilesPerRun: 999 },
      hookContext: { enabled: true, maxChars: 50 },
    });
    expect(mergeDefaults({ architecture: { cache: { location: 'bogus' } } }).architecture?.cache.location).toBe('project');
  });

  it('opens, migrates, and rebuilds a corrupt cache database', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'wai-db-'));
    try {
      const dbPath = path.join(root, 'architecture.sqlite');
      const first = openArchitectureDatabase(dbPath);
      const version = first.db.prepare('PRAGMA user_version').get() as { user_version: number };
      expect(version.user_version).toBe(14);
      const tables = first.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all() as { name: string }[];
      expect(tables.map((t) => t.name)).toContain('workspaces');
      first.close();

      writeFileSync(dbPath, 'not a sqlite database');
      const rebuilt = openArchitectureDatabase(dbPath);
      const tables2 = rebuilt.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all() as { name: string }[];
      expect(tables2.map((t) => t.name)).toContain('workspaces');
      rebuilt.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('keeps old active snapshot on failed publish and retains two published snapshots', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'wai-store-'));
    const opened = openArchitectureDatabase(path.join(root, 'architecture.sqlite'));
    try {
      const store = new ArchitectureSnapshotStore(opened.db);
      store.ensureBaselineWorkspace(1, root);
      const git = { headCommit: null, treeOid: null, dirtyTree: false, stamp: null };
      const base = {
        workspaceId: 'baseline',
        projectId: 1,
        manifestHash: 'a'.repeat(64),
        providerSetHash: 'p',
        configHash: 'c',
        git,
        indexVersion: 1,
      };
      const s1 = store.createBuilding(base);
      const stats = {
        filesDiscovered: 0,
        filesIndexed: 0,
        filesParsed: 0,
        filesFailed: 0,
        filesSkipped: 0,
        filesReused: 0,
        cacheHits: 0,
        symbols: 0,
        edges: 0,
        evidence: 0,
        durationMs: 0,
        truncated: false,
        peakRssBytes: 0,
      };
      expect(store.publish(s1.snapshotId, 'partial', stats, ['semantic-provider-missing'], git)).toBe(true);
      const s2 = store.createBuilding(base);
      store.fail(s2.snapshotId, 'boom');
      expect(store.activeSnapshot('baseline')?.snapshot_id).toBe(s1.snapshotId);

      const s3 = store.createBuilding(base);
      store.publish(s3.snapshotId, 'partial', stats, ['semantic-provider-missing'], git);
      const s4 = store.createBuilding(base);
      store.publish(s4.snapshotId, 'partial', stats, ['semantic-provider-missing'], git);
      store.applyRetention(2);
      const kept = store.listSnapshots('baseline', 10).map((s) => s.snapshot_id);
      expect(kept).toContain(s4.snapshotId);
      expect(kept).toContain(s3.snapshotId);
      expect(kept).not.toContain(s1.snapshotId);
      const building = store.createBuilding(base);
      store.recoverOnBoot();
      expect(store.getSnapshot(building.snapshotId)?.status).toBe('failed');
      expect(store.getSnapshot(building.snapshotId)?.failure_reason).toBe('daemon-restart');
    } finally {
      opened.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('prunes analysis cache by LRU capacity', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'wai-cache-'));
    const opened = openArchitectureCacheDatabase(path.join(root, 'analysis-cache.sqlite'));
    try {
      const cache = new ArchitectureAnalysisCache(opened.db);
      for (const id of ['a', 'b', 'c']) {
        cache.set(id.repeat(64).slice(0, 64), {
          contentHash: 'a'.repeat(64),
          providerId: 'p',
          providerVersion: '1',
          configHash: 'c',
          language: 'typescript',
        }, JSON.stringify({ payload: id.repeat(100) }));
      }
      expect(cache.totalBytes()).toBeGreaterThan(150);
      const beforeAdd = cache.cachedTotalBytes();
      cache.set('d'.repeat(64), {
        contentHash: 'b'.repeat(64),
        providerId: 'p',
        providerVersion: '1',
        configHash: 'c',
        language: 'typescript',
      }, JSON.stringify({ payload: 'd'.repeat(100) }));
      expect(cache.cachedTotalBytes()).toBeGreaterThan(beforeAdd ?? 0);
      expect(cache.prune(120)).toBeGreaterThan(0);
      expect(cache.totalBytes()).toBeLessThanOrEqual(120);
    } finally {
      opened.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('round-trips architecture settings through the settings store', async () => {
    const db = openDatabase(':memory:');
    setDaemonSettingsDb(db);
    try {
      const saved = await writeDaemonSettings({
        ...DEFAULT_DAEMON_SETTINGS,
        architecture: {
          ...DEFAULT_ARCHITECTURE_SETTINGS,
          enabled: false,
          cache: { location: 'global', analysisMaxBytes: 1234 },
        },
      });
      expect(saved.architecture?.enabled).toBe(false);
      expect((await readDaemonSettings()).architecture).toMatchObject({
        enabled: false,
        cache: { location: 'global', analysisMaxBytes: 1234 },
      });
    } finally {
      setDaemonSettingsDb(null);
      db.close();
    }
  });

  it('enforces a project index lock and clears stale locks', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'wai-lock-'));
    try {
      const lock = new ArchitectureProjectLock(root);
      lock.acquire();
      expect(() => new ArchitectureProjectLock(root).acquire()).toThrowError(
        expect.objectContaining({ code: 'index-busy', status: 409 }),
      );
      lock.release();
      const next = new ArchitectureProjectLock(root);
      next.acquire();
      next.release();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('architecture service pipeline and routes', () => {
  let mainDb: ReturnType<typeof openDatabase>;
  let projects: ProjectRepository;
  let projectRoot: string;
  let projectId: number;
  let service: ArchitectureService;
  let settings: ArchitectureSettings;

  beforeEach(() => {
    mainDb = openDatabase(':memory:');
    projects = new ProjectRepository(mainDb);
    projectRoot = mkdtempSync(path.join(tmpdir(), 'wai-service-'));
    write(projectRoot, 'package.json', JSON.stringify({ name: 'fixture', version: '1.0.0', scripts: { build: 'node -e "process.exit(1)"' } }, null, 2));
    write(projectRoot, 'src/a.ts', "import { b } from './b.js';\nexport function alpha(n: number) { return b + n; }\n");
    write(projectRoot, 'src/b.ts', 'export const b = 1;\nexport class Beta {}\n');
    write(projectRoot, '.env', 'SECRET=do-not-read\n');
    write(projectRoot, 'bin.dat', 'a\0b');
    write(projectRoot, '.weave/architecture/modules/keep.yaml', 'keep: true\n');
    const row = projects.register({ path: projectRoot, name: 'fixture', token: 'tok', source: 'init' });
    projectId = row.id;
    settings = withTsProvider({
      ...DEFAULT_ARCHITECTURE_SETTINGS,
      cache: { ...DEFAULT_ARCHITECTURE_SETTINGS.cache },
      providers: { ...DEFAULT_ARCHITECTURE_SETTINGS.providers },
      semanticReview: { ...DEFAULT_ARCHITECTURE_SETTINGS.semanticReview },
      hookContext: { ...DEFAULT_ARCHITECTURE_SETTINGS.hookContext },
      autoIndex: { enabled: false, delayMs: 3000 },
    });
    service = new ArchitectureService({ projects, getSettings: () => settings });
  });

  afterEach(() => {
    service.close();
    mainDb.close();
    rmSync(projectRoot, { recursive: true, force: true });
  });

  it('marks un-staged worktree edits stale and clears them after reindex', async () => {
    write(projectRoot, '.gitignore', '.weave/architecture/cache/\n');
    execFileSync('git', ['init'], { cwd: projectRoot });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: projectRoot });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: projectRoot });
    execFileSync('git', ['add', '.'], { cwd: projectRoot });
    execFileSync('git', ['-c', 'commit.gpgsign=false', 'commit', '-m', 'init'], { cwd: projectRoot });
    await service.indexAndWait(projectId);
    const fresh = await service.queries.status(projectId, { lazy: false });
    expect(fresh.index.stale).toBe(false);
    write(projectRoot, 'src/a.ts', "import { b } from './b.js';\nexport function alpha(n: number) { return b + n + 1; }\n");
    const dirty = await service.queries.status(projectId, { lazy: false });
    expect(dirty.index.stale).toBe(true);
    await service.indexAndWait(projectId);
    const rebuilt = await service.queries.status(projectId, { lazy: false });
    expect(rebuilt.index.stale).toBe(false);
  });

  it('treats git-only stamp changes as fresh when the worktree manifest matches', async () => {
    write(projectRoot, '.gitignore', '.weave/architecture/cache/\n');
    execFileSync('git', ['init'], { cwd: projectRoot });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: projectRoot });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: projectRoot });
    execFileSync('git', ['add', '.'], { cwd: projectRoot });
    execFileSync('git', ['-c', 'commit.gpgsign=false', 'commit', '-m', 'init'], { cwd: projectRoot });
    await service.indexAndWait(projectId);
    write(projectRoot, 'src/a.ts', "import { b } from './b.js';\nexport function alpha(n: number) { return b + n + 5; }\n");
    await service.indexAndWait(projectId, 'incremental');
    execFileSync('git', ['add', 'src/a.ts'], { cwd: projectRoot });
    execFileSync('git', ['-c', 'commit.gpgsign=false', 'commit', '-m', 'update'], { cwd: projectRoot });
    const committed = await service.queries.status(projectId, { lazy: false });
    expect(committed.index.stale).toBe(false);
  });

  it('reuses unchanged files by stat metadata on incremental rebuild and reparses changed ones', async () => {
    await service.indexAndWait(projectId, 'full');
    write(projectRoot, 'src/a.ts', "import { b } from './b.js';\nexport function alpha(n: number) { return b + n + 2; }\n");
    const result = await service.indexAndWait(projectId, 'incremental');
    expect(result.stats.filesParsed).toBeLessThanOrEqual(1);
    expect(result.stats.filesReused).toBeGreaterThanOrEqual(1);
    const symbols = await service.symbols(projectId, { q: 'alpha' });
    expect((symbols.items as Array<Record<string, unknown>>)[0]).toMatchObject({ name: 'alpha', filePath: 'src/a.ts' });
  });

  it('keeps one storage snapshot across repeated incremental builds and retains the storage root', async () => {
    const first = await service.indexAndWait(projectId, 'full');
    const ids = [first.snapshotId];
    for (let i = 0; i < 4; i += 1) {
      write(
        projectRoot,
        'src/a.ts',
        `import { b } from './b.js';\nexport function alpha(n: number) { return b + n + ${i + 3}; }\n`,
      );
      ids.push((await service.indexAndWait(projectId, 'incremental')).snapshotId);
    }
    expect(new Set(ids).size).toBe(5);
    const latest = await service.queries.getSnapshot(projectId, ids[4]!);
    expect((latest.snapshot as Record<string, unknown>).snapshotId).toBe(ids[4]);
    const firstViewed = await service.queries.getSnapshot(projectId, ids[0]!);
    expect((firstViewed.counts as Record<string, unknown>).symbols).toBeGreaterThan(0);
    expect(firstViewed.counts).toMatchObject(latest.counts as Record<string, unknown>);
    const status = await service.queries.status(projectId, { lazy: false });
    expect((status.index as Record<string, unknown>).activeSnapshotId).toBe(ids[4]);
    const files = await service.queries.snapshotFiles(projectId, ids[4]!, { limit: '50' });
    expect((files.items as Array<Record<string, unknown>>).some((f) => f.filePath === 'src/a.ts')).toBe(true);
    const found = await service.symbols(projectId, { q: 'alpha' });
    expect((found.items as Array<Record<string, unknown>>).some((item) => item.name === 'alpha')).toBe(true);
    const short = await service.symbols(projectId, { q: 'al' });
    expect((short.items as Array<Record<string, unknown>>).some((item) => item.name === 'alpha')).toBe(true);
  });

  it('reports project languages with missing providers and marks unsupported-language projects partial', async () => {
    write(projectRoot, 'src/legacy.c', 'int add(int a, int b) { return a + b; }\n');
    const beforeIndex = (await service.queries.providers(projectId)) as {
      coverage: Array<{ language: string; status: string; installCommand?: string }>;
      recommended?: Array<{ package: string; languages: string[] }>;
    };
    expect(beforeIndex.coverage.find((c) => c.language === 'c')).toMatchObject({ status: 'missing', installCommand: 'weave arch providers install @weavecode/weave-provider-tree-sitter-c' });
    expect(beforeIndex.coverage.find((c) => c.language === 'typescript')?.status).toBe('available');
    expect(beforeIndex.recommended?.some((r) => r.languages.includes('c'))).toBe(true);
    await service.indexAndWait(projectId, 'full');
    const providers = (await service.queries.providers(projectId)) as {
      coverage: Array<{ language: string; status: string; reason?: string; installCommand?: string }>;
    };
    expect(providers.coverage.find((c) => c.language === 'c')).toMatchObject({
      status: 'missing',
      reason: 'provider-missing',
      installCommand: 'weave arch providers install @weavecode/weave-provider-tree-sitter-c',
    });
    const overview = (await service.queries.overview(projectId)) as {
      coverage: Array<{ language: string; status: string }>;
    };
    expect(overview.coverage.find((c) => c.language === 'c')?.status).toBe('missing');

    rmSync(path.join(projectRoot, 'src/a.ts'));
    rmSync(path.join(projectRoot, 'src/b.ts'));
    const cOnly = await service.indexAndWait(projectId, 'full');
    expect(cOnly.status).toBe('partial');
    expect(cOnly.degradedReasons).toContain('semantic-provider-missing');
  });

  it('indexes syntax symbols/edges when semantic analysis is degraded and does not execute scripts', async () => {
    const result = await service.indexAndWait(projectId);
    expect(result.status).toBe('partial');
    expect(result.degradedReasons).toContain('provider-degraded:typescript:no-tsconfig');
    expect(result.degradedReasons).toContain('binary-skipped');
    expect(result.stats.filesParsed).toBe(2);
    expect(result.stats.symbols).toBeGreaterThanOrEqual(4);
    expect(result.stats.edges).toBeGreaterThanOrEqual(1);
    expect(existsSync(path.join(projectRoot, '.weave/architecture/cache/architecture.sqlite'))).toBe(true);
    expect(existsSync(path.join(projectRoot, 'marker'))).toBe(false);

    const status = await service.queries.status(projectId, { lazy: false });
    expect(status.index).toMatchObject({ state: 'partial', stale: false, dirty: false });
    expect((status.cache as Record<string, unknown>).location).toBe('project');
    expect((status.cache as Record<string, unknown>).path).toBe('.weave/architecture/cache');
    const symbols = await service.symbols(projectId, { q: 'alpha' });
    expect((symbols.items as unknown[]).length).toBe(1);
    expect((symbols.items as Array<Record<string, unknown>>)[0]).toMatchObject({
      name: 'alpha',
      filePath: 'src/a.ts',
      analysisLevel: 'syntax',
    });
    const evidence = await service.evidence(projectId, {});
    expect((evidence.items as unknown[]).length).toBeGreaterThan(0);
    const overview = await service.queries.overview(projectId, { lazy: false });
    expect(overview).toMatchObject({ indexed: true, state: 'partial' });
    expect((overview.counts as Record<string, unknown>).modules).toBe(0);
    expect((overview.counts as Record<string, unknown>).rules).toBe(0);
    expect((overview.counts as Record<string, unknown>).proposals).toBe(0);
  });

  it('parses the changed file and its consumers and hits cache on revert', async () => {
    await service.indexAndWait(projectId);
    write(projectRoot, 'src/b.ts', 'export const b = 2;\nexport function gamma() { return b; }\n');
    const second = await service.indexAndWait(projectId);
    expect(second.stats.filesParsed).toBe(2);
    const symbols2 = await service.symbols(projectId, { q: 'gamma' });
    expect((symbols2.items as unknown[]).length).toBe(1);

    write(projectRoot, 'src/b.ts', 'export const b = 1;\nexport class Beta {}\n');
    const third = await service.indexAndWait(projectId);
    expect(third.stats.cacheHits).toBeGreaterThanOrEqual(1);
    expect(third.stats.filesParsed).toBeLessThanOrEqual(1);
  });

  it('serves read-only routes with scoping, validation, and archive cache cleanup', async () => {
    await service.reindex(projectId);
    await service.waitForIdle(projectId);
    const deps = { projects, architecture: service } as unknown as WeaveServerDeps;

    const status = await callRoute(deps, 'GET', `/projects/${projectId}/architecture/status?workspaceId=baseline`);
    expect(status.status).toBe(200);
    expect(status.body.projectId).toBe(projectId);

    const overview = await callRoute(deps, 'GET', `/projects/${projectId}/architecture/overview`);
    expect(overview.status).toBe(200);
    expect(overview.body.indexed).toBe(true);
    const overviewProviders = overview.body.providers as Array<Record<string, unknown>>;
    expect(overviewProviders.find((p) => p.id === 'builtin-document')).toMatchObject({
      source: 'builtin',
      status: 'available',
      languages: ['markdown'],
      extensions: ['.md', '.mdx'],
    });
    expect(overviewProviders.every((p) => !('manifestPath' in p) && !('capabilities' in p) && !('checksum' in p))).toBe(true);

    const badLimit = await callRoute(deps, 'GET', `/projects/${projectId}/architecture/snapshots?limit=abc`);
    expect(badLimit.status).toBe(400);
    expect(badLimit.body.code).toBe('invalid-input');

    const noWorkspace = await callRoute(deps, 'GET', `/projects/${projectId}/architecture/status?workspaceId=wt:x`);
    expect(noWorkspace.status).toBe(404);

    const providers = await callRoute(deps, 'GET', `/projects/${projectId}/architecture/providers`);
    expect(providers.status).toBe(200);
    expect((providers.body.coverage as Array<Record<string, unknown>>).find((item) => item.language === 'typescript')).toMatchObject({
      language: 'typescript',
      status: 'available',
      providerId: 'typescript',
    });

    const snapshots = await callRoute(deps, 'GET', `/projects/${projectId}/architecture/snapshots`);
    const snapshotId = (snapshots.body.snapshots as Array<Record<string, unknown>>)[0]!.snapshotId as string;
    const files = await callRoute(deps, 'GET', `/projects/${projectId}/architecture/snapshots/${snapshotId}/files`);
    expect(files.status).toBe(200);
    expect((files.body.items as Array<Record<string, unknown>>).some((f) => f.filePath === '.env' && f.fileStatus === 'skipped-sensitive')).toBe(true);
    expect((files.body.items as Array<Record<string, unknown>>).some((f) => f.filePath === 'bin.dat' && f.fileStatus === 'skipped-binary')).toBe(true);
    expect((files.body.items as Array<Record<string, unknown>>).some((f) => f.filePath.startsWith('.weave/'))).toBe(false);

    const reindex = await callRoute(deps, 'POST', `/projects/${projectId}/architecture/reindex`, { mode: 'incremental' });
    expect(reindex.status).toBe(202);
    expect(reindex.body.accepted).toBe(true);
    await service.waitForIdle(projectId);

    const forbidden = await runWithCallerScope({ scopeProjects: [] }, () =>
      callRoute(deps, 'GET', `/projects/${projectId}/architecture/overview`),
    );
    expect(forbidden.status).toBe(403);

    await service.onProjectArchived(projectId, projectRoot);
    expect(existsSync(path.join(projectRoot, '.weave/architecture/cache'))).toBe(false);
    expect(existsSync(path.join(projectRoot, '.weave/architecture/modules/keep.yaml'))).toBe(true);
  });

  it('aborts an in-flight build on archive and reopens cleanly afterwards', async () => {
    const accepted = await service.reindex(projectId, 'full');
    expect(accepted.accepted).toBe(true);
    await service.onProjectArchived(projectId, projectRoot);
    const cacheDir = path.join(projectRoot, '.weave/architecture/cache');
    expect(existsSync(cacheDir)).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(existsSync(cacheDir)).toBe(false);
    const rebuilt = await service.indexAndWait(projectId, 'full');
    expect(rebuilt.snapshotId).toBeTruthy();
    expect(existsSync(path.join(cacheDir, 'architecture.sqlite'))).toBe(true);
  });

  it('supports global cache location and kill switch', async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), 'wai-data-'));
    const prev = process.env.WEAVE_DATA_DIR;
    process.env.WEAVE_DATA_DIR = dataDir;
    try {
      settings = {
        ...settings,
        cache: { ...settings.cache, location: 'global' },
      };
      await service.indexAndWait(projectId);
      expect(existsSync(path.join(dataDir, 'cache', 'architecture', String(projectId), 'architecture.sqlite'))).toBe(true);
      expect(existsSync(path.join(projectRoot, '.weave/architecture/cache'))).toBe(false);
      const status = await service.queries.status(projectId, { lazy: false });
      expect((status.cache as Record<string, unknown>).location).toBe('global');
      expect((status.cache as Record<string, unknown>).path).toBe(`<cache>/architecture/${projectId}`);

      settings = { ...settings, enabled: false };
      await expect(service.queries.status(projectId)).rejects.toMatchObject({ code: 'architecture-disabled', status: 503 });
    } finally {
      service.close();
      if (prev === undefined) delete process.env.WEAVE_DATA_DIR;
      else process.env.WEAVE_DATA_DIR = prev;
      rmSync(dataDir, { recursive: true, force: true, maxRetries: 3 });
    }
  });
});
