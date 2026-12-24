import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openArchitectureDatabase } from '../architecture/persistence/database.js';
import { aggregateDependencyRows, queryDependencyProjection } from '../architecture/persistence/graph-projection.js';
import { groupOfDependencyFile, groupOfDependencyRef } from '../architecture/graph-grouping.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('dependency category classification', () => {
  it('classifies bare imports as libraries and local/call targets as unresolved', () => {
    expect(groupOfDependencyRef('react', 'imports')).toMatchObject({
      id: 'external:react',
      kind: 'external',
      category: 'external-library',
    });
    expect(groupOfDependencyRef('@scope/pkg/sub/path', 'imports')).toMatchObject({
      id: 'external:@scope/pkg',
      kind: 'external',
      category: 'external-library',
    });
    expect(groupOfDependencyRef('./util', 'imports')).toMatchObject({
      id: 'unresolved-local:./util',
      kind: 'unresolved',
      category: 'unresolved-local',
    });
    expect(groupOfDependencyRef('@/assets/a', 'loads-dynamically')).toMatchObject({
      id: 'unresolved-local:@/assets/a',
      category: 'unresolved-local',
    });
    expect(groupOfDependencyRef('helper', 'calls')).toMatchObject({
      id: 'unresolved-symbol:helper',
      kind: 'unresolved',
      category: 'unresolved-symbol',
    });
    expect(groupOfDependencyRef('', 'imports')).toMatchObject({
      id: 'unresolved-symbol:(unresolved)',
      category: 'unresolved-symbol',
    });
    expect(groupOfDependencyFile('packages/a/src/x.ts', [], 'package')).toMatchObject({
      kind: 'package',
      category: 'source',
    });
  });

  it('aggregates mixed edge relations into distinct category nodes', () => {
    const { nodes, edges } = aggregateDependencyRows(
      [
        {
          relation: 'imports',
          resolution_status: 'unresolved',
          to_ref: 'react',
          confidence: 1,
          evidence_id: 'e1',
          from_file: 'packages/a/src/x.ts',
          to_file: null,
        },
        {
          relation: 'calls',
          resolution_status: 'unresolved',
          to_ref: 'react',
          confidence: 1,
          evidence_id: 'e2',
          from_file: 'packages/a/src/x.ts',
          to_file: null,
        },
      ],
      [],
      'package',
    );
    expect(nodes.map((n) => [n.id, n.category]).sort()).toEqual([
      ['external:react', 'external-library'],
      ['package:packages/a', 'source'],
      ['unresolved-symbol:react', 'unresolved-symbol'],
    ]);
    expect(edges).toHaveLength(2);
  });

  it('filters library nodes and edges before projection caps', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'wai-dep-cat-'));
    dirs.push(dir);
    const archDb = openArchitectureDatabase(path.join(dir, 'architecture.sqlite'));
    const db = archDb.db;
    try {
      db.exec('PRAGMA foreign_keys = OFF');
      const projectionId = 'a'.repeat(64);
      const nodes = [
        { id: 'package:a', name: 'a', kind: 'package', category: 'source', path: 'a' },
        { id: 'package:b', name: 'b', kind: 'package', category: 'source', path: 'b' },
        { id: 'external:react', name: 'react', kind: 'external', category: 'external-library', path: 'react' },
        { id: 'unresolved-local:./util', name: './util', kind: 'unresolved', category: 'unresolved-local', path: './util' },
        { id: 'unresolved-symbol:helper', name: 'helper', kind: 'unresolved', category: 'unresolved-symbol', path: 'helper' },
      ];
      const insertNode = db.prepare(
        'INSERT INTO graph_projection_nodes (projection_id, node_id, kind, name, path, payload_json) VALUES (?, ?, ?, ?, ?, ?)',
      );
      for (const node of nodes) insertNode.run(projectionId, node.id, node.kind, node.name, node.path, JSON.stringify(node));
      const insertEdge = db.prepare(
        `INSERT INTO graph_projection_edges
         (projection_id, edge_id, from_node_id, to_node_id, relation, count, resolved, unresolved, confidence, evidence_refs_json, payload_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const edges = [
        ['e1', 'package:a', 'package:b', 1],
        ['e2', 'package:a', 'external:react', 2],
        ['e3', 'package:a', 'unresolved-local:./util', 3],
        ['e4', 'package:b', 'unresolved-symbol:helper', 4],
      ] as const;
      for (const [id, from, to, count] of edges) {
        insertEdge.run(
          projectionId,
          id,
          from,
          to,
          'imports',
          count,
          0,
          count,
          0.5,
          '[]',
          JSON.stringify({ from, to, relation: 'imports', count, resolved: 0, unresolved: count, confidence: 0.5, evidenceRefs: [] }),
        );
      }
      const filtered = queryDependencyProjection(db, projectionId, { direction: 'both', includeExternal: false });
      expect(filtered.nodes.map((n) => n.id).sort()).toEqual([
        'package:a',
        'package:b',
        'unresolved-local:./util',
        'unresolved-symbol:helper',
      ]);
      expect(filtered.edges.map((e) => `${e.from}->${e.to}`).sort()).toEqual([
        'package:a->package:b',
        'package:a->unresolved-local:./util',
        'package:b->unresolved-symbol:helper',
      ]);
      expect(filtered.hiddenExternalNodes).toBe(1);
      expect(filtered.hiddenExternalEdges).toBe(1);

      const all = queryDependencyProjection(db, projectionId, { direction: 'both', includeExternal: true });
      expect(all.nodes).toHaveLength(5);
      expect(all.edges).toHaveLength(4);

      const noUnresolved = queryDependencyProjection(db, projectionId, {
        direction: 'both',
        includeExternal: false,
        includeUnresolved: false,
      });
      expect(noUnresolved.nodes.map((n) => n.id).sort()).toEqual(['package:a', 'package:b']);
      expect(noUnresolved.edges.map((e) => `${e.from}->${e.to}`)).toEqual(['package:a->package:b']);
      expect(noUnresolved.hiddenUnresolvedNodes).toBe(2);
      expect(noUnresolved.hiddenUnresolvedEdges).toBe(2);
    } finally {
      archDb.close();
    }
  });
});
