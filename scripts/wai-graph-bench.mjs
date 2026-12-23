#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptPath = fileURLToPath(import.meta.url);
if (!process.execArgv.includes('tsx')) {
  const result = execFileSync(process.execPath, ['--import', 'tsx', scriptPath, ...process.argv.slice(2)], {
    stdio: 'inherit',
    env: process.env,
  });
  process.exit(result ?? 0);
}

function parseArgs(argv) {
  const out = { profile: 'quick', out: null };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--profile') out.profile = argv[++i];
    else if (argv[i] === '--out') out.out = argv[++i];
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const PROFILES = {
  S: { nodes: 50, edges: 150 },
  M: { nodes: 250, edges: 1200 },
  L: { nodes: 1000, edges: 6000 },
  XL: { nodes: 3000, edges: 24000 },
  XXL: { nodes: 10000, edges: 80000 },
};
const selected =
  args.profile === 'all'
    ? Object.keys(PROFILES)
    : args.profile === 'quick'
      ? ['S', 'M', 'L']
      : [args.profile.toUpperCase()].filter((name) => name in PROFILES);
if (selected.length === 0) {
  console.error(`unknown profile: ${args.profile} (use S/M/L/XL/XXL/all/quick)`);
  process.exit(1);
}

const { openArchitectureDatabase } = await import(
  '../packages/weave-server/src/daemon/architecture/persistence/database.ts'
);
const { ArchitectureSnapshotStore } = await import(
  '../packages/weave-server/src/daemon/architecture/persistence/snapshot-store.ts'
);
const { ensureDependencyProjection } = await import(
  '../packages/weave-server/src/daemon/architecture/persistence/graph-projection.ts'
);
const { buildGraphBootstrap, buildGraphExpand } = await import(
  '../packages/weave-server/src/daemon/architecture/graph-query.ts'
);

function moduleFixture(index) {
  const t = '2026-01-01T00:00:00.000Z';
  return {
    schemaVersion: 1,
    id: `m${index}`,
    name: `M${index}`,
    description: '',
    responsibility: [],
    includedPaths: [`m${index}/**`],
    allowedDependencies: [],
    forbiddenDependencies: [],
    status: 'approved',
    evidenceRefs: [],
    docRefs: [],
    decisionRefs: [],
    revision: 1,
    createdAt: t,
    updatedAt: t,
  };
}

function createFixture(nodeCount, edgeCount) {
  const opened = openArchitectureDatabase(':memory:');
  const db = opened.db;
  const store = new ArchitectureSnapshotStore(db);
  store.ensureBaselineWorkspace(1, '/fixture');
  const git = { headCommit: null, treeOid: null, dirtyTree: false, stamp: null };
  const built = store.createBuilding({
    workspaceId: 'baseline',
    projectId: 1,
    manifestHash: 'a'.repeat(64),
    providerSetHash: 'p',
    configHash: 'c',
    git,
    indexVersion: 1,
  });
  const modules = Array.from({ length: nodeCount }, (_, i) => moduleFixture(i));
  db.exec('BEGIN IMMEDIATE');
  try {
    const insertSymbol = db.prepare(
      `INSERT INTO symbols
         (snapshot_id, stable_symbol_key, provider_symbol_id, file_path, name, qualified_name, kind, signature,
          start_line, start_column, end_line, end_column, analysis_level, resolution_status, identity_quality)
       VALUES (?, ?, NULL, ?, ?, ?, 'module', NULL, 1, 0, 1, 0, 'syntax', 'resolved', 'syntax-location-v1')`,
    );
    for (let i = 0; i < nodeCount; i += 1) {
      insertSymbol.run(built.snapshotId, `s${i}`, `m${i}/file.ts`, `m${i}`, `m${i}`);
    }
    const insertEdge = db.prepare(
      `INSERT INTO edges
         (snapshot_id, edge_key, from_symbol_key, to_symbol_key, to_ref, relation, origin, confidence,
          resolution_status, type_only, re_export, evidence_id, metadata_json)
       VALUES (?, ?, ?, ?, NULL, 'imports', 'ast', 1.0, 'resolved', 0, 0, NULL, NULL)`,
    );
    const seen = new Set();
    let index = 0;
    let step = 1;
    while (seen.size < edgeCount) {
      const from = index % nodeCount;
      const to = (from + step) % nodeCount;
      index += 1;
      if (from === to) continue;
      const key = `${from}:${to}`;
      if (seen.has(key)) {
        step = step >= nodeCount - 1 ? 1 : step + 1;
        continue;
      }
      seen.add(key);
      insertEdge.run(built.snapshotId, `e${seen.size}`, `s${from}`, `s${to}`);
    }
  } finally {
    db.exec('COMMIT');
  }
  const stats = {
    filesDiscovered: nodeCount,
    filesIndexed: nodeCount,
    filesParsed: nodeCount,
    filesFailed: 0,
    filesSkipped: 0,
    filesReused: 0,
    cacheHits: 0,
    symbols: nodeCount,
    edges: edgeCount,
    evidence: 0,
    durationMs: 0,
    truncated: false,
    peakRssBytes: 0,
  };
  store.publish(built.snapshotId, 'ready', stats, [], git);
  return { opened, db, snapshotId: built.snapshotId, modules };
}

const timed = (fn) => {
  const started = performance.now();
  const value = fn();
  return { ms: Number((performance.now() - started).toFixed(2)), value };
};

const report = {
  generatedAt: new Date().toISOString(),
  requestedProfile: args.profile,
  results: {},
};

for (const name of selected) {
  const spec = PROFILES[name];
  const fixture = createFixture(spec.nodes, spec.edges);
  try {
    const rssBefore = process.memoryUsage().rss;
    const ref = {
      snapshot_id: fixture.snapshotId,
      project_id: 1,
      workspace_id: 'baseline',
    };
    const build = timed(() => ensureDependencyProjection(fixture.db, ref, fixture.modules, 'module'));
    const bootstrapFirst = timed(() =>
      buildGraphBootstrap(fixture.db, fixture.snapshotId, fixture.modules, { workspaceId: 'baseline', limit: 200 }),
    );
    const bootstrapWarm = timed(() =>
      buildGraphBootstrap(fixture.db, fixture.snapshotId, fixture.modules, { workspaceId: 'baseline', limit: 200 }),
    );
    const expand = timed(() =>
      buildGraphExpand(fixture.db, fixture.snapshotId, fixture.modules, {
        workspaceId: 'baseline',
        nodeId: 'module:m0',
        direction: 'both',
        limit: 100,
      }),
    );
    const projectionRows = {
      nodes: Number(fixture.db.prepare('SELECT COUNT(*) AS n FROM graph_projection_nodes').get().n),
      edges: Number(fixture.db.prepare('SELECT COUNT(*) AS n FROM graph_projection_edges').get().n),
      adjacency: Number(fixture.db.prepare('SELECT COUNT(*) AS n FROM graph_projection_adjacency').get().n),
    };
    report.results[name] = {
      spec,
      projectionId: build.value,
      buildProjectionMs: build.ms,
      bootstrapFirstPageMs: bootstrapFirst.ms,
      bootstrapWarmMs: bootstrapWarm.ms,
      bootstrapReturned: {
        nodes: bootstrapFirst.value.nodes.length,
        edges: bootstrapFirst.value.edges.length,
        hasMore: bootstrapFirst.value.hasMore,
      },
      expandMs: expand.ms,
      expandReturned: {
        nodes: expand.value.nodes.length,
        edges: expand.value.edges.length,
        hasMore: expand.value.hasMore,
      },
      projectionRows,
      rssDeltaBytes: process.memoryUsage().rss - rssBefore,
    };
  } finally {
    fixture.opened.close();
  }
}

const text = JSON.stringify(report, null, 2);
if (args.out) {
  const outPath = path.resolve(args.out);
  writeFileSync(outPath, `${text}\n`, 'utf8');
  console.log(JSON.stringify({ outPath, profiles: Object.keys(report.results) }));
} else {
  console.log(text);
}
