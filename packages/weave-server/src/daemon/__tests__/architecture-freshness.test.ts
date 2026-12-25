import { describe, it, expect, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildFreshnessReport, formatArchitectureToolText } from '../architecture/queries/freshness.js';
import { ArchitectureService } from '../architecture/service.js';
import { DEFAULT_ARCHITECTURE_SETTINGS, type ArchitectureSettings } from '../settings/schema.js';
import { openDatabase } from '../../db/db.js';
import { ProjectRepository } from '../../repositories/projects.js';
import { withTsProvider } from './provider-fixture.js';

const dirs: string[] = [];
const cleanups: Array<() => void | Promise<void>> = [];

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

function fixture(): string {
  const root = mk('wai-fresh-');
  write(root, 'package.json', JSON.stringify({ name: 'fresh', version: '1.0.0' }));
  write(root, 'src/a.ts', "import { b } from './b.js';\nexport function alpha() { return b; }\n");
  write(root, 'src/b.ts', 'export const b = 1;\n');
  return root;
}

function settings(autoIndex: { enabled: boolean; delayMs: number }): ArchitectureSettings {
  return withTsProvider({
    ...DEFAULT_ARCHITECTURE_SETTINGS,
    cache: { ...DEFAULT_ARCHITECTURE_SETTINGS.cache },
    providers: { ...DEFAULT_ARCHITECTURE_SETTINGS.providers },
    semanticReview: { ...DEFAULT_ARCHITECTURE_SETTINGS.semanticReview },
    hookContext: { ...DEFAULT_ARCHITECTURE_SETTINGS.hookContext },
    runtimeEvidence: { ...(DEFAULT_ARCHITECTURE_SETTINGS.runtimeEvidence ?? { enabled: false, maxEntries: 1000 }) },
    autoIndex,
  });
}

async function waitFor(predicate: () => Promise<boolean> | boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  expect(await predicate()).toBe(true);
}

afterEach(async () => {
  for (const fn of cleanups.splice(0)) {
    try {
      await fn();
    } catch {
      /* ignore */
    }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

describe('architecture freshness', () => {
  it('reports pending, changed and deleted states without hiding stale results', () => {
    const now = 1_000;
    const pending = buildFreshnessReport({
      activeSnapshotId: 's1',
      pendingFiles: [{ path: 'src/a.ts', firstSeenMs: now - 50, lastSeenMs: now - 10, indexing: true }],
      checkedAt: now,
    });
    expect(pending).toMatchObject({ state: 'indexing', stale: true, pendingCount: 1, oldestEditAgeMs: 50 });
    const stale = buildFreshnessReport({ activeSnapshotId: 's1', pendingFiles: [], changedFiles: ['src/a.ts'], checkedAt: now });
    expect(stale).toMatchObject({ state: 'stale', stale: true, changedFiles: ['src/a.ts'] });
    const degraded = buildFreshnessReport({
      activeSnapshotId: 's1',
      pendingFiles: [],
      watcherDegraded: 'watch-limit-reached',
      checkedAt: now,
    });
    expect(degraded).toMatchObject({ state: 'degraded', stale: true, reason: 'watch-limit-reached' });
    const unknown = buildFreshnessReport({ activeSnapshotId: null, pendingFiles: [], checkedAt: now });
    expect(unknown).toMatchObject({ state: 'unknown', stale: false, reason: 'no-snapshot' });
  });

  it('formats MCP stale banners for referenced files and footers for unreferenced pending files', () => {
    const freshness = buildFreshnessReport({
      activeSnapshotId: 's1',
      pendingFiles: [
        { path: 'src/a.ts', firstSeenMs: Date.now() - 100, lastSeenMs: Date.now() - 20, indexing: false },
        { path: 'src/other.ts', firstSeenMs: Date.now() - 100, lastSeenMs: Date.now() - 20, indexing: false },
      ],
    });
    const text = formatArchitectureToolText({ items: [{ filePath: 'src/a.ts' }], freshness });
    expect(text).toMatch(/^⚠️ Some files referenced below/);
    expect(text).toContain('src/a.ts');
    expect(text).toContain('src/other.ts');
    expect(text).toContain('(Note: 1 file(s) elsewhere');
    const fresh = buildFreshnessReport({ activeSnapshotId: 's1', pendingFiles: [] });
    expect(formatArchitectureToolText({ items: [], freshness: fresh })).toBe(JSON.stringify({ items: [], freshness: fresh }));
  });

  it('detects non-git drift through referenced-file verification and full status reconcile', async () => {
    const mainDb = openDatabase(':memory:');
    const projects = new ProjectRepository(mainDb);
    const root = fixture();
    const projectId = projects.register({ path: root, name: 'fresh', token: 'tok-fresh', source: 'init' }).id;
    const service = new ArchitectureService({
      projects,
      getSettings: () => settings({ enabled: false, delayMs: 120 }),
    });
    cleanups.push(async () => {
      await service.close();
      mainDb.close();
    });
    await service.indexAndWait(projectId, 'full');

    const clean = (await service.symbols(projectId, { q: 'alpha' })) as { stale: boolean; freshness: { state: string } };
    expect(clean.stale).toBe(false);
    expect(clean.freshness.state).toBe('fresh');

    write(root, 'src/a.ts', "import { b } from './b.js';\nexport function alpha() { return b + 1; }\n");
    const stale = (await service.symbols(projectId, { q: 'alpha' })) as {
      stale: boolean;
      freshness: { state: string; changedFiles: string[] };
    };
    expect(stale.stale).toBe(true);
    expect(stale.freshness.state).toBe('stale');
    expect(stale.freshness.changedFiles).toContain('src/a.ts');

    const status = (await service.queries.status(projectId)) as {
      index: { stale: boolean; freshness: { state: string } };
    };
    expect(status.index.stale).toBe(true);
    expect(status.index.freshness.state).toBe('stale');
    await service.indexAndWait(projectId, 'incremental');
    const rebuilt = (await service.queries.status(projectId)) as { index: { stale: boolean } };
    expect(rebuilt.index.stale).toBe(false);
  });

  it('rebuilds after an external file edit without hook events while autoIndex is enabled', async () => {
    const mainDb = openDatabase(':memory:');
    const projects = new ProjectRepository(mainDb);
    const root = fixture();
    const projectId = projects.register({ path: root, name: 'watch', token: 'tok-watch', source: 'init' }).id;
    const service = new ArchitectureService({
      projects,
      getSettings: () => settings({ enabled: true, delayMs: 200 }),
    });
    cleanups.push(async () => {
      await service.close();
      mainDb.close();
    });
    await service.indexAndWait(projectId, 'full');
    const count = async () =>
      ((await service.queries.listSnapshots(projectId, '20')) as { snapshots: unknown[] }).snapshots.length;
    const before = await count();
    write(root, 'src/a.ts', "import { b } from './b.js';\nexport function alpha() { return b + 2; }\n");
    await waitFor(async () => (await count()) > before);
    await service.waitForIdle(projectId);
    const clean = (await service.symbols(projectId, { q: 'alpha' })) as { stale: boolean };
    expect(clean.stale).toBe(false);
  });
});
