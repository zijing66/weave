import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ArchitectureAutoIndexScheduler, type AutoIndexConfig } from '../architecture/auto-index.js';
import { ArchitectureService } from '../architecture/service.js';
import { DEFAULT_ARCHITECTURE_SETTINGS, type ArchitectureSettings } from '../settings/schema.js';
import { openDatabase } from '../../db/db.js';
import { ProjectRepository } from '../../repositories/projects.js';
import { HookEventBus } from '../../hooks/bus.js';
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
  const root = mk('wai-auto-');
  write(root, 'package.json', JSON.stringify({ name: 'auto', version: '1.0.0' }));
  write(root, 'src/a.ts', "import { b } from './b.js';\nexport function alpha() { return b; }\n");
  write(root, 'src/b.ts', 'export const b = 1;\n');
  return root;
}

function settings(autoIndex: AutoIndexConfig): ArchitectureSettings {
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

afterEach(async () => {
  vi.useRealTimers();
  for (const fn of cleanups.splice(0)) {
    try {
      await fn();
    } catch {
      /* ignore */
    }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

function emitEdit(bus: HookEventBus, projectId: number, filePath: string): void {
  bus.emit({
    kind: 'event.ingested',
    eventId: 1,
    projectId,
    sessionId: 's1',
    eventType: 'PostToolUse',
    editedFile: filePath,
    at: new Date().toISOString(),
  });
}

describe('architecture event-driven auto indexing', () => {
  it('coalesces a batch of edits, keeps pending until commit, and requeues while busy', () => {
    vi.useFakeTimers();
    const calls: Array<{ projectId: number; files: string[]; startedAt: number }> = [];
    let busy = false;
    const scheduler = new ArchitectureAutoIndexScheduler({
      config: () => ({ enabled: true, delayMs: 1000 }),
      indexedFilesOf: () => 100000,
      onFlush: (projectId, files, startedAt) => {
        calls.push({ projectId, files, startedAt });
        return !busy;
      },
    });
    scheduler.record(1, 'src/a.ts');
    scheduler.record(1, 'src/b.ts');
    scheduler.record(1, 'src/c.ts');
    scheduler.record(1, 'src/a.ts');
    vi.advanceTimersByTime(999);
    expect(calls).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.files.sort()).toEqual(['src/a.ts', 'src/b.ts', 'src/c.ts']);
    expect(scheduler.getPending(1).map((p) => p.path).sort()).toEqual(['src/a.ts', 'src/b.ts', 'src/c.ts']);
    expect(scheduler.getPending(1).every((p) => p.indexing)).toBe(true);
    vi.advanceTimersByTime(1);
    scheduler.record(1, 'src/a.ts');
    scheduler.complete(1, calls[0]!.startedAt, true);
    expect(scheduler.getPending(1).map((p) => p.path)).toEqual(['src/a.ts']);
    vi.advanceTimersByTime(1000);
    expect(calls).toHaveLength(2);
    scheduler.complete(1, calls[1]!.startedAt, true);
    expect(scheduler.getPending(1)).toEqual([]);

    busy = true;
    scheduler.record(2, 'src/c.ts');
    vi.advanceTimersByTime(400);
    expect(calls).toHaveLength(3);
    busy = false;
    vi.advanceTimersByTime(1000);
    expect(calls).toHaveLength(4);
    expect(calls[3]).toMatchObject({ projectId: 2, files: ['src/c.ts'] });
    scheduler.close();
  });

  it('escalates to a full rescan above a ratio of indexed files without dropping a fixed-size batch', () => {
    vi.useFakeTimers();
    const calls: Array<{ projectId: number; files: string[]; startedAt: number; fullRescan: boolean }> = [];
    const scheduler = new ArchitectureAutoIndexScheduler({
      config: () => ({ enabled: true, delayMs: 1000 }),
      indexedFilesOf: (projectId) => (projectId === 1 ? 100_000 : 10),
      onFlush: (projectId, files, startedAt, fullRescan) => {
        calls.push({ projectId, files, startedAt, fullRescan });
        return true;
      },
    });

    for (let i = 0; i < 6000; i += 1) scheduler.record(1, `src/file-${i}.ts`);
    vi.advanceTimersByTime(1000);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.fullRescan).toBe(false);
    expect(calls[0]!.files).toHaveLength(6000);
    scheduler.complete(1, calls[0]!.startedAt, true);
    expect(scheduler.getPending(1)).toEqual([]);

    scheduler.record(2, 'src/a.ts');
    scheduler.record(2, 'src/b.ts');
    vi.advanceTimersByTime(1000);
    expect(calls).toHaveLength(2);
    expect(calls[1]!.fullRescan).toBe(false);
    scheduler.complete(2, calls[1]!.startedAt, true);

    scheduler.record(2, 'src/a.ts');
    scheduler.record(2, 'src/b.ts');
    scheduler.record(2, 'src/c.ts');
    vi.advanceTimersByTime(1000);
    expect(calls).toHaveLength(3);
    expect(calls[2]!.fullRescan).toBe(true);
    expect([...calls[2]!.files].sort()).toEqual(['src/a.ts', 'src/b.ts', 'src/c.ts']);
    scheduler.complete(2, calls[2]!.startedAt, true);
    expect(scheduler.getPending(2)).toEqual([]);
    scheduler.close();
  });

  it('does not auto-index on page reads, but edits trigger a single debounced incremental rebuild', async () => {
    const mainDb = openDatabase(':memory:');
    const projects = new ProjectRepository(mainDb);
    const root = fixture();
    const projectId = projects.register({ path: root, name: 'auto', token: 'tok-auto', source: 'init' }).id;
    const bus = new HookEventBus();
    const svcSettings = settings({ enabled: true, delayMs: 120 });
    const service = new ArchitectureService({
      projects,
      getSettings: () => svcSettings,
      hookBus: bus,
    });
    cleanups.push(async () => {
      await service.close();
      mainDb.close();
    });

    const before = (await service.queries.overview(projectId)) as { indexed: boolean };
    expect(before.indexed).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(((await service.queries.overview(projectId)) as { indexed: boolean }).indexed).toBe(false);

    await service.indexAndWait(projectId);
    const snapshots = async () =>
      ((await service.queries.listSnapshots(projectId, '10')).snapshots as Array<Record<string, unknown>>).length;
    expect(await snapshots()).toBe(1);

    write(root, 'src/a.ts', "import { b } from './b.js';\nexport function alpha() { return b + 1; }\n");
    write(root, 'src/b.ts', 'export const b = 2;\n');
    emitEdit(bus, projectId, path.join(root, 'src/a.ts'));
    emitEdit(bus, projectId, path.join(root, 'src/a.ts'));
    emitEdit(bus, projectId, path.join(root, 'src/b.ts'));
    await new Promise((resolve) => setTimeout(resolve, 350));
    await service.waitForIdle(projectId);
    expect(await snapshots()).toBe(2);
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(await snapshots()).toBe(2);
  });

  it('respects autoIndex.enabled=false', async () => {
    const mainDb = openDatabase(':memory:');
    const projects = new ProjectRepository(mainDb);
    const root = fixture();
    const projectId = projects.register({ path: root, name: 'auto-off', token: 'tok-off', source: 'init' }).id;
    const bus = new HookEventBus();
    const service = new ArchitectureService({
      projects,
      getSettings: () => settings({ enabled: false, delayMs: 100 }),
      hookBus: bus,
    });
    cleanups.push(async () => {
      await service.close();
      mainDb.close();
    });
    await service.indexAndWait(projectId);
    write(root, 'src/a.ts', 'export function alpha() { return 2; }\n');
    emitEdit(bus, projectId, path.join(root, 'src/a.ts'));
    await new Promise((resolve) => setTimeout(resolve, 220));
    const result = (await service.queries.listSnapshots(projectId, '10')) as { snapshots: unknown[] };
    expect(result.snapshots).toHaveLength(1);
  });
});
