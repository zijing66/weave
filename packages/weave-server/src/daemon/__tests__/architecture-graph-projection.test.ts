import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ArchitectureModule, ProviderFileResult } from '@weavecode/core';
import { openArchitectureDatabase } from '../architecture/persistence/database.js';
import { ArchitectureSnapshotStore, type SnapshotStats } from '../architecture/persistence/snapshot-store.js';
import {
  dependencyProjectionConfigHash,
  ensureDependencyProjection,
  fileMetricsConfigHash,
  graphProjectionId,
  queryDependencyProjection,
} from '../architecture/persistence/graph-projection.js';
import { buildComposition, buildDependencies } from '../architecture/composition.js';
import { buildGraphBootstrap, buildGraphExpand, buildGraphPatch } from '../architecture/graph-query.js';

const git = { headCommit: null, treeOid: null, dirtyTree: false, stamp: null };
const stats: SnapshotStats = {
  filesDiscovered: 2,
  filesIndexed: 2,
  filesParsed: 2,
  filesFailed: 0,
  filesSkipped: 0,
  filesReused: 0,
  cacheHits: 0,
  symbols: 3,
  edges: 2,
  evidence: 2,
  durationMs: 0,
  truncated: false,
  peakRssBytes: 0,
};

function moduleFixture(id: string, include: string): ArchitectureModule {
  return {
    schemaVersion: 1,
    id,
    name: `Module ${id}`,
    description: '',
    responsibility: [],
    includedPaths: [include],
    allowedDependencies: [],
    forbiddenDependencies: [],
    status: 'approved',
    evidenceRefs: [],
    docRefs: [],
    decisionRefs: [],
    revision: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

function writeFixtureSnapshot(
  store: ArchitectureSnapshotStore,
  workspaceId: string,
  projectId: number,
  files: Array<{
    path: string;
    symbols: Array<{ key: string; name: string }>;
    imports?: Array<{ to?: string; toSymbolKey?: string; ref?: string }>;
    routes?: Array<{ framework: string; method: string; path: string; handler: string; toSymbolKey?: string; toRef?: string }>;
  }>,
): string {
  const built = store.createBuilding({
    workspaceId,
    projectId,
    manifestHash: 'a'.repeat(64),
    providerSetHash: 'p',
    configHash: 'c',
    git,
    indexVersion: 1,
  });
  for (const file of files) {
    const result: ProviderFileResult = {
      file: file.path,
      contentHash: 'b'.repeat(64),
      language: 'typescript',
      status: 'ok',
      symbols: file.symbols.map((s, i) => ({
        key: s.key,
        kind: 'function',
        name: s.name,
        qualifiedName: s.name,
        span: { startLine: i + 1, startColumn: 0, endLine: i + 1, endColumn: 1 },
        identityQuality: 'syntax-location-v1',
      })),
      edges: [
        ...(file.imports ?? []).map((imp, i) => ({
          relation: 'imports',
          from: { file: file.path, symbolKey: file.symbols[0]?.key },
          to: imp.to ? { file: imp.to, symbolKey: imp.toSymbolKey } : { ref: imp.ref },
          resolution: imp.to ? 'resolved' : 'external',
          evidence: { file: file.path, line: i + 1 },
        })),
        ...(file.routes ?? []).map((route, i) => ({
          relation: 'registers',
          from: { file: file.path, symbolKey: file.symbols[0]?.key },
          to: route.toSymbolKey ? { file: file.path, symbolKey: route.toSymbolKey } : { ref: route.toRef ?? route.handler },
          resolution: route.toSymbolKey ? 'resolved' : 'unresolved',
          metadata: { route: { framework: route.framework, method: route.method, path: route.path } },
          evidence: { file: file.path, line: i + 1 },
        })),
      ],
    };
    store.writeDiscoveredFile(
      built.snapshotId,
      { file: file.path, blobHash: 'b'.repeat(64), language: 'typescript', status: 'present', sizeBytes: 10, lineCount: 2 },
      result,
    );
  }
  store.publish(built.snapshotId, 'ready', stats, [], git);
  return built.snapshotId;
}

describe('graph projection foundation', () => {
  it('persists a snapshot-scoped module dependency projection and reuses it', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'wai-projection-'));
    const opened = openArchitectureDatabase(path.join(root, 'architecture.sqlite'));
    try {
      const store = new ArchitectureSnapshotStore(opened.db);
      store.ensureBaselineWorkspace(1, root);
      const snapshotId = writeFixtureSnapshot(store, 'baseline', 1, [
        { path: 'packages/a/src/a.ts', symbols: [{ key: 'a:fn', name: 'fn' }], imports: [{ to: 'packages/b/src/b.ts', toSymbolKey: 'b:fn' }] },
        { path: 'packages/b/src/b.ts', symbols: [{ key: 'b:fn', name: 'fn' }], imports: [{ ref: 'react' }] },
      ]);
      const modules = [moduleFixture('a', 'packages/a/**'), moduleFixture('b', 'packages/b/**')];
      const first = buildDependencies(opened.db, snapshotId, modules, {
        workspaceId: 'baseline',
        groupBy: 'module',
        direction: 'both',
        depth: 1,
      });
      expect(first.nodes.map((n) => n.id).sort()).toEqual(['external:react', 'module:a', 'module:b']);
      expect(first.edges.map((e) => `${e.from}->${e.to}`)).toContain('module:a->module:b');

      const rows = opened.db
        .prepare('SELECT projection_id, project_id, workspace_id, snapshot_id, projection_type, config_hash FROM graph_projections')
        .all() as Array<{ projection_id: string; project_id: number; workspace_id: string; snapshot_id: string; projection_type: string; config_hash: string }>;
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        project_id: 1,
        workspace_id: 'baseline',
        snapshot_id: snapshotId,
        projection_type: 'module-deps',
        config_hash: dependencyProjectionConfigHash(modules, 'module'),
      });
      expect(rows[0]!.projection_id).toBe(
        graphProjectionId({
          projectId: 1,
          workspaceId: 'baseline',
          snapshotId,
          projectionType: 'module-deps',
          configHash: dependencyProjectionConfigHash(modules, 'module'),
        }),
      );
      const nodeCount = (opened.db.prepare('SELECT COUNT(*) AS n FROM graph_projection_nodes').get() as { n: number }).n;
      const edgeCount = (opened.db.prepare('SELECT COUNT(*) AS n FROM graph_projection_edges').get() as { n: number }).n;
      const adjCount = (opened.db.prepare('SELECT COUNT(*) AS n FROM graph_projection_adjacency').get() as { n: number }).n;
      expect(nodeCount).toBe(3);
      expect(edgeCount).toBe(2);
      expect(adjCount).toBe(4);

      buildDependencies(opened.db, snapshotId, modules, { workspaceId: 'baseline', groupBy: 'module', depth: 1 });
      expect((opened.db.prepare('SELECT COUNT(*) AS n FROM graph_projections').get() as { n: number }).n).toBe(1);

      const changedModules = [moduleFixture('a', 'packages/a/**'), moduleFixture('b2', 'packages/b/**')];
      buildDependencies(opened.db, snapshotId, changedModules, { workspaceId: 'baseline', groupBy: 'module', depth: 1 });
      const rowsAfter = opened.db
        .prepare('SELECT config_hash FROM graph_projections')
        .all() as Array<{ config_hash: string }>;
      expect(rowsAfter).toHaveLength(1);
      expect(rowsAfter[0]!.config_hash).toBe(dependencyProjectionConfigHash(changedModules, 'module'));
    } finally {
      opened.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('keeps workspace projections isolated and cascades on snapshot deletion', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'wai-projection-ws-'));
    const opened = openArchitectureDatabase(path.join(root, 'architecture.sqlite'));
    try {
      const store = new ArchitectureSnapshotStore(opened.db);
      store.ensureBaselineWorkspace(1, root);
      const worktree = store.ensureWorkspace({
        workspaceId: 'wt:test',
        projectId: 1,
        kind: 'session-worktree',
        adminName: 'test',
        sessionId: 'sess-1',
        canonicalPath: path.join(root, 'wt'),
        branch: 'feat',
      });
      expect(worktree.workspace_id).toBe('wt:test');
      const modules = [moduleFixture('a', 'packages/a/**'), moduleFixture('b', 'packages/b/**')];
      const baseSnapshot = writeFixtureSnapshot(store, 'baseline', 1, [
        { path: 'packages/a/src/a.ts', symbols: [{ key: 'a:fn', name: 'fn' }], imports: [{ to: 'packages/b/src/b.ts', toSymbolKey: 'b:fn' }] },
        { path: 'packages/b/src/b.ts', symbols: [{ key: 'b:fn', name: 'fn' }] },
      ]);
      const wtSnapshot = writeFixtureSnapshot(store, 'wt:test', 1, [
        { path: 'packages/b/src/b.ts', symbols: [{ key: 'b:fn', name: 'fn' }], imports: [{ ref: 'react' }] },
      ]);
      const base = buildDependencies(opened.db, baseSnapshot, modules, { workspaceId: 'baseline', groupBy: 'module', depth: 1 });
      const wt = buildDependencies(opened.db, wtSnapshot, modules, { workspaceId: 'wt:test', groupBy: 'module', depth: 1 });
      expect(base.nodes.map((n) => n.id).sort()).toEqual(['module:a', 'module:b']);
      expect(wt.nodes.map((n) => n.id).sort()).toEqual(['external:react', 'module:b']);

      const baseProjection = ensureDependencyProjection(
        opened.db,
        { snapshot_id: baseSnapshot, project_id: 1, workspace_id: 'baseline' },
        modules,
        'module',
      );
      const baseView = queryDependencyProjection(opened.db, baseProjection, { direction: 'both' });
      expect(baseView.edges.map((e) => `${e.from}->${e.to}`)).toEqual(['module:a->module:b']);
      const wtProjection = ensureDependencyProjection(
        opened.db,
        { snapshot_id: wtSnapshot, project_id: 1, workspace_id: 'wt:test' },
        modules,
        'module',
      );
      expect(wtProjection).not.toBe(baseProjection);

      opened.db.prepare('DELETE FROM index_snapshots WHERE snapshot_id = ?').run(wtSnapshot);
      const remaining = opened.db
        .prepare('SELECT workspace_id, snapshot_id FROM graph_projections')
        .all() as Array<{ workspace_id: string; snapshot_id: string }>;
      expect(remaining).toEqual([{ workspace_id: 'baseline', snapshot_id: baseSnapshot }]);
    } finally {
      opened.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('exposes route nodes in graph projection while keeping them out of dependency views', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'wai-projection-route-'));
    const opened = openArchitectureDatabase(path.join(root, 'architecture.sqlite'));
    try {
      const store = new ArchitectureSnapshotStore(opened.db);
      store.ensureBaselineWorkspace(1, root);
      const snapshotId = writeFixtureSnapshot(store, 'baseline', 1, [
        {
          path: 'packages/a/src/routes.ts',
          symbols: [
            { key: 'a:handler', name: 'listUsers' },
            { key: 'a:other', name: 'other' },
          ],
          routes: [
            { framework: 'express', method: 'GET', path: '/users', handler: 'listUsers', toSymbolKey: 'a:handler' },
            { framework: 'express', method: 'POST', path: '/users', handler: 'createUser', toRef: 'createUser' },
          ],
        },
      ]);
      const modules = [moduleFixture('a', 'packages/a/**')];
      const bootstrap = buildGraphBootstrap(opened.db, snapshotId, modules, { workspaceId: 'baseline', limit: 20 });
      const routeNodes = bootstrap.nodes.filter((n) => n.kind === 'route');
      expect(routeNodes.map((n) => n.name).sort()).toEqual(['GET /users', 'POST /users']);
      expect(routeNodes.every((n) => n.category === 'route' && n.path === 'packages/a/src/routes.ts')).toBe(true);
      expect(bootstrap.edges.filter((e) => e.relation === 'registers')).toHaveLength(2);
      const handler = bootstrap.nodes.find((n) => n.kind === 'symbol' && n.name === 'listUsers');
      expect(handler?.category).toBe('route');
      expect(bootstrap.edges.some((e) => e.from.startsWith('route:') && e.to === handler?.id)).toBe(true);

      const deps = buildDependencies(opened.db, snapshotId, modules, {
        workspaceId: 'baseline',
        groupBy: 'module',
        direction: 'both',
        depth: 1,
      });
      expect(deps.nodes.some((n) => n.kind === 'route' || n.category === 'route')).toBe(false);
      expect(deps.edges.some((e) => e.relation === 'registers')).toBe(false);

      const projectionId = ensureDependencyProjection(
        opened.db,
        { snapshot_id: snapshotId, project_id: 1, workspace_id: 'baseline' },
        modules,
        'module',
      );
      const withRoutes = queryDependencyProjection(opened.db, projectionId, {
        direction: 'both',
        includeRoutes: true,
      });
      expect(withRoutes.nodes.some((n) => n.kind === 'route')).toBe(true);
    } finally {
      opened.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('serves bounded bootstrap pages and node-scoped expand from the projection', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'wai-projection-graph-'));
    const opened = openArchitectureDatabase(path.join(root, 'architecture.sqlite'));
    try {
      const store = new ArchitectureSnapshotStore(opened.db);
      store.ensureBaselineWorkspace(1, root);
      const snapshotId = writeFixtureSnapshot(store, 'baseline', 1, [
        {
          path: 'packages/a/src/a.ts',
          symbols: [{ key: 'a:fn', name: 'fn' }],
          imports: [{ to: 'packages/b/src/b.ts', toSymbolKey: 'b:fn' }, { ref: 'react' }],
        },
        { path: 'packages/b/src/b.ts', symbols: [{ key: 'b:fn', name: 'fn' }], imports: [{ ref: 'node:fs' }] },
      ]);
      const modules = [moduleFixture('a', 'packages/a/**'), moduleFixture('b', 'packages/b/**')];
      const first = buildGraphBootstrap(opened.db, snapshotId, modules, {
        workspaceId: 'baseline',
        limit: 1,
      });
      expect(first.edges).toHaveLength(1);
      expect(first.hasMore).toBe(true);
      expect(first.nextCursor).toBeTruthy();
      expect(first.nodes.map((n) => n.id)).toEqual(expect.arrayContaining([first.edges[0]!.from, first.edges[0]!.to]));
      const second = buildGraphBootstrap(opened.db, snapshotId, modules, {
        workspaceId: 'baseline',
        limit: 10,
        cursor: first.nextCursor,
      });
      expect(second.hasMore).toBe(false);
      expect(second.edges.length).toBeGreaterThan(0);

      const expanded = buildGraphExpand(opened.db, snapshotId, modules, {
        workspaceId: 'baseline',
        nodeId: 'module:a',
        direction: 'out',
      });
      expect(expanded.center?.id).toBe('module:a');
      expect(expanded.edges.every((e) => e.from === 'module:a')).toBe(true);
      expect(expanded.nodes.map((n) => n.id)).toContain('module:b');
      expect(() =>
        buildGraphExpand(opened.db, snapshotId, modules, { workspaceId: 'baseline', nodeId: 'module:missing' }),
      ).toThrow(expect.objectContaining({ code: 'graph-node-not-found', status: 404 }));
      expect(() =>
        buildGraphBootstrap(opened.db, snapshotId, modules, { workspaceId: 'baseline', cursor: 'bad-cursor' }),
      ).toThrow(expect.objectContaining({ code: 'invalid-input', status: 400 }));
    } finally {
      opened.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('loads graph by absolute depth layers rooted at the project node', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'wai-projection-depth-'));
    const opened = openArchitectureDatabase(path.join(root, 'architecture.sqlite'));
    try {
      const store = new ArchitectureSnapshotStore(opened.db);
      store.ensureBaselineWorkspace(1, root);
      const snapshotId = writeFixtureSnapshot(store, 'baseline', 1, [
        {
          path: 'packages/a/src/a.ts',
          symbols: [{ key: 'a:fn', name: 'fn' }],
          imports: [{ to: 'packages/b/src/b.ts', toSymbolKey: 'b:fn' }, { ref: 'react' }],
        },
        { path: 'packages/b/src/b.ts', symbols: [{ key: 'b:fn', name: 'fn' }], imports: [{ ref: 'node:fs' }] },
      ]);
      const modules = [moduleFixture('a', 'packages/a/**'), moduleFixture('b', 'packages/b/**')];
      const shallow = buildGraphBootstrap(opened.db, snapshotId, modules, {
        workspaceId: 'baseline',
        depth: 1,
        projectName: 'demo',
      });
      expect(shallow.depth).toBe(1);
      const rootNode = shallow.nodes.find((n) => n.kind === 'project');
      expect(rootNode).toMatchObject({ id: 'project:root', name: 'demo', level: 0 });
      expect(shallow.nodes.filter((n) => n.kind === 'module').map((n) => [n.id, n.level])).toEqual([
        ['module:a', 1],
        ['module:b', 1],
      ]);
      expect(shallow.nodes.some((n) => n.kind === 'external')).toBe(false);
      expect(shallow.edges.filter((e) => e.relation === 'contains').map((e) => e.to).sort()).toEqual(['module:a', 'module:b']);
      expect(shallow.edges.some((e) => e.from === 'module:a' && e.to === 'module:b')).toBe(true);
      expect(shallow.nextCursor).toBeNull();
      expect(shallow.hasMore).toBe(false);

      const deeper = buildGraphBootstrap(opened.db, snapshotId, modules, {
        workspaceId: 'baseline',
        depth: 2,
        projectName: 'demo',
      });
      expect(deeper.nodes.filter((n) => n.kind === 'external').map((n) => [n.id, n.level]).sort()).toEqual([
        ['external:node:fs', 2],
        ['external:react', 2],
      ]);
      expect(deeper.edges.some((e) => e.to === 'external:react')).toBe(true);
      const hidden = buildGraphBootstrap(opened.db, snapshotId, modules, {
        workspaceId: 'baseline',
        depth: 2,
        includeExternal: false,
        projectName: 'demo',
      });
      expect(hidden.nodes.some((n) => n.kind === 'external')).toBe(false);
      expect(hidden.hiddenExternalNodes).toBe(2);
      expect(() =>
        buildGraphBootstrap(opened.db, snapshotId, modules, { workspaceId: 'baseline', depth: 0 }),
      ).toThrow(expect.objectContaining({ code: 'invalid-input', status: 400 }));
    } finally {
      opened.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('builds incremental graph patch between two snapshots and resets unknown bases', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'wai-projection-patch-'));
    const opened = openArchitectureDatabase(path.join(root, 'architecture.sqlite'));
    try {
      const store = new ArchitectureSnapshotStore(opened.db);
      store.ensureBaselineWorkspace(1, root);
      const modules = [moduleFixture('a', 'packages/a/**'), moduleFixture('b', 'packages/b/**')];
      const s1 = writeFixtureSnapshot(store, 'baseline', 1, [
        { path: 'packages/a/src/a.ts', symbols: [{ key: 'a:fn', name: 'fn' }], imports: [{ to: 'packages/b/src/b.ts', toSymbolKey: 'b:fn' }] },
        { path: 'packages/b/src/b.ts', symbols: [{ key: 'b:fn', name: 'fn' }] },
      ]);
      const first = buildGraphBootstrap(opened.db, s1, modules, { workspaceId: 'baseline', limit: 10 });
      expect(first.projectionId).toBeTruthy();
      const s2 = writeFixtureSnapshot(store, 'baseline', 1, [
        { path: 'packages/a/src/a.ts', symbols: [{ key: 'a:fn', name: 'fn' }], imports: [{ ref: 'react' }] },
      ]);
      const patch = buildGraphPatch(opened.db, s2, modules, {
        workspaceId: 'baseline',
        baseProjectionId: first.projectionId!,
      });
      expect(patch.resetRequired).toBe(false);
      expect(patch.baseSnapshotId).toBe(s1);
      expect(patch.targetSnapshotId).toBe(s2);
      expect(patch.operations.removeNodeIds).toContain('module:b');
      expect(patch.operations.removeEdgeIds.length).toBeGreaterThan(0);
      expect(patch.operations.upsertEdges.map((e) => `${e.from}->${e.to}`)).toContain('module:a->external:react');
      expect(patch.operations.upsertNodes.map((n) => n.id)).toContain('external:react');

      const idempotent = buildGraphPatch(opened.db, s2, modules, {
        workspaceId: 'baseline',
        baseProjectionId: patch.targetProjectionId!,
      });
      expect(idempotent.resetRequired).toBe(false);
      expect(idempotent.operations).toEqual({ upsertNodes: [], removeNodeIds: [], upsertEdges: [], removeEdgeIds: [] });

      const missing = buildGraphPatch(opened.db, s2, modules, {
        workspaceId: 'baseline',
        baseProjectionId: 'f'.repeat(64),
      });
      expect(missing.resetRequired).toBe(true);
      expect(missing.reason).toBe('base-projection-not-found');
    } finally {
      opened.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('builds file metrics projection for composition and leaves snapshot intact when projection write fails', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'wai-projection-fail-'));
    const opened = openArchitectureDatabase(path.join(root, 'architecture.sqlite'));
    try {
      const store = new ArchitectureSnapshotStore(opened.db);
      store.ensureBaselineWorkspace(1, root);
      const snapshotId = writeFixtureSnapshot(store, 'baseline', 1, [
        { path: 'packages/a/src/a.ts', symbols: [{ key: 'a:fn', name: 'fn' }], imports: [{ ref: 'react' }] },
      ]);
      const composition = buildComposition(opened.db, snapshotId, 'proj', [], {
        workspaceId: 'baseline',
        area: 'files',
        color: 'none',
        depth: 5,
        limit: 200,
      });
      expect(composition.root?.children?.length).toBeGreaterThan(0);
      const metrics = opened.db
        .prepare("SELECT projection_type, config_hash FROM graph_projections WHERE projection_type = 'file-metrics'")
        .get() as { projection_type: string; config_hash: string } | undefined;
      expect(metrics?.config_hash).toBe(fileMetricsConfigHash());

      opened.db.exec(`
        CREATE TRIGGER fail_projection_insert BEFORE INSERT ON graph_projections
        BEGIN SELECT RAISE(ABORT, 'projection write failed'); END;
      `);
      expect(() =>
        buildDependencies(opened.db, snapshotId, [], { workspaceId: 'baseline', groupBy: 'package', depth: 1 }),
      ).toThrow(/projection write failed/);
      expect(store.activeSnapshot('baseline')?.snapshot_id).toBe(snapshotId);
      opened.db.exec('DROP TRIGGER fail_projection_insert');
      const recovered = buildDependencies(opened.db, snapshotId, [], {
        workspaceId: 'baseline',
        groupBy: 'package',
        depth: 1,
      });
      expect(recovered.nodes.length).toBeGreaterThan(0);
    } finally {
      opened.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
