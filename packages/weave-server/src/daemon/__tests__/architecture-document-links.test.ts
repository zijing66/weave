import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseMarkdownFile } from '../architecture/providers/builtin-document/markdown.js';
import { buildArchitectureSnapshot } from '../architecture/index/pipeline.js';
import { openArchitectureDatabase } from '../architecture/persistence/database.js';
import { buildGraphBootstrap } from '../architecture/graph-query.js';
import { buildDependencies } from '../architecture/composition.js';
import { DEFAULT_ARCHITECTURE_SETTINGS } from '../settings/schema.js';
import { resetDiscoveryCache } from '../architecture/providers/discovery.js';

const dirs: string[] = [];
const savedData = process.env.WEAVE_DATA_DIR;
beforeEach(() => {
  resetDiscoveryCache();
});
afterEach(() => {
  resetDiscoveryCache();
  if (savedData === undefined) delete process.env.WEAVE_DATA_DIR;
  else process.env.WEAVE_DATA_DIR = savedData;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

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

describe('markdown document relations', () => {
  it('extracts document sections and explicit file/symbol references', () => {
    const fileSet = new Set(['docs/guide.md', 'src/app.ts']);
    const content = [
      '# Guide',
      'See [entry](../src/app.ts#Greeter) and `src/app.ts`.',
      'Call `Greeter` or `helperThing()` in code.',
      '## Guide',
      '```ts',
      '[ignored](../src/app.ts) `Greeter`',
      '```',
    ].join('\n');
    const parsed = parseMarkdownFile('docs/guide.md', content, 'hash', 'markdown', { fileSet });
    expect(parsed.status).toBe('ok');
    expect(parsed.origin).toBe('documentation');
    const sections = parsed.symbols.filter((s) => s.kind === 'namespace');
    expect(sections.map((s) => s.metadata?.slug)).toEqual(['guide', 'guide-1']);
    const refs = parsed.edges;
    expect(refs.some((e) => e.to.file === 'src/app.ts' && e.to.ref === 'Greeter')).toBe(true);
    expect(refs.some((e) => e.to.file === 'src/app.ts' && !e.to.ref)).toBe(true);
    expect(refs.some((e) => !e.to.file && e.to.ref === 'Greeter')).toBe(true);
    expect(refs.some((e) => !e.to.file && e.to.ref === 'helperThing')).toBe(true);
    expect(refs.every((e) => e.origin === 'documentation' && e.relation === 'references')).toBe(true);
    expect(refs.some((e) => e.evidence.line === 6)).toBe(false);
  });

  it('resolves doc links to code symbols and exposes doc nodes in the graph projection', async () => {
    const root = mk('wai-doc-project-');
    const cache = mk('wai-doc-cache-');
    write(root, 'src/app.ts', 'export function Greeter() { return 1; }\nexport function helperThing() { return 2; }\n');
    write(
      root,
      'docs/guide.md',
      [
        '# Guide',
        'See [Greeter](../src/app.ts#Greeter) and `src/app.ts`.',
        'Call `helperThing()`.',
      ].join('\n'),
    );
    const opened = openArchitectureDatabase(path.join(cache, 'architecture.sqlite'));
    try {
      const result = await buildArchitectureSnapshot(opened.db, {
        projectId: 1,
        projectRoot: root,
        settings: DEFAULT_ARCHITECTURE_SETTINGS,
        mode: 'full',
      });
      const docFile = opened.db
        .prepare("SELECT language FROM snapshot_files WHERE snapshot_id = ? AND file_path = 'docs/guide.md'")
        .get(result.snapshotId) as { language: string } | undefined;
      expect(docFile?.language).toBe('markdown');
      const edges = opened.db
        .prepare(
          `SELECT e.relation, e.resolution_status, e.origin, ts.file_path AS target_file, ts.name AS target_name
           FROM edges e
           JOIN symbols fs ON fs.snapshot_id = e.snapshot_id AND fs.stable_symbol_key = e.from_symbol_key
           LEFT JOIN symbols ts ON ts.snapshot_id = e.snapshot_id AND ts.stable_symbol_key = e.to_symbol_key
           WHERE e.snapshot_id = ? AND fs.file_path = 'docs/guide.md' AND e.relation = 'references'`,
        )
        .all(result.snapshotId) as Array<{
        relation: string;
        resolution_status: string;
        origin: string;
        target_file: string | null;
        target_name: string | null;
      }>;
      expect(edges.every((e) => e.origin === 'documentation')).toBe(true);
      expect(edges.some((e) => e.target_name === 'Greeter' && e.resolution_status === 'resolved')).toBe(true);
      expect(edges.some((e) => e.target_name === 'helperThing' && e.resolution_status === 'partially-resolved')).toBe(true);
      expect(edges.some((e) => e.target_file === 'src/app.ts' && e.target_name === 'app.ts')).toBe(true);

      const graph = buildGraphBootstrap(opened.db, result.snapshotId, [], { workspaceId: 'baseline' });
      expect(graph.nodes.some((n) => n.kind === 'doc' && n.path === 'docs/guide.md')).toBe(true);
      expect(graph.edges.some((e) => e.from.startsWith('doc:docs/guide.md') && e.relation === 'references')).toBe(true);

      const hidden = buildDependencies(opened.db, result.snapshotId, [], {
        workspaceId: 'baseline',
        groupBy: 'module',
        depth: 1,
        includeDocumentation: false,
      });
      expect(hidden.nodes.some((n) => n.kind === 'doc')).toBe(false);
      const shown = buildDependencies(opened.db, result.snapshotId, [], {
        workspaceId: 'baseline',
        groupBy: 'module',
        depth: 1,
        includeDocumentation: true,
      });
      expect(shown.nodes.some((n) => n.kind === 'doc')).toBe(true);
    } finally {
      opened.close();
    }
  });

  it('invalidates pending document references when target symbols are added', async () => {
    const root = mk('wai-doc-inc-project-');
    const cache = mk('wai-doc-inc-cache-');
    write(root, 'src/app.ts', 'export function Greeter() { return 1; }\n');
    write(root, 'docs/guide.md', 'Call `helperThing()`.\n');
    const opened = openArchitectureDatabase(path.join(cache, 'architecture.sqlite'));
    try {
      const first = await buildArchitectureSnapshot(opened.db, {
        projectId: 1,
        projectRoot: root,
        settings: DEFAULT_ARCHITECTURE_SETTINGS,
        mode: 'full',
      });
      const before = opened.db
        .prepare(
          `SELECT e.resolution_status, ts.name AS target_name
           FROM edges e
           JOIN symbols fs ON fs.snapshot_id = e.snapshot_id AND fs.stable_symbol_key = e.from_symbol_key
           LEFT JOIN symbols ts ON ts.snapshot_id = e.snapshot_id AND ts.stable_symbol_key = e.to_symbol_key
           WHERE e.snapshot_id = ? AND fs.file_path = 'docs/guide.md'`,
        )
        .all(first.snapshotId) as Array<{ resolution_status: string; target_name: string | null }>;
      expect(before.some((e) => e.resolution_status === 'unresolved')).toBe(true);

      write(root, 'src/app.ts', 'export function Greeter() { return 1; }\nexport function helperThing() { return 2; }\n');
      const second = await buildArchitectureSnapshot(opened.db, {
        projectId: 1,
        projectRoot: root,
        settings: DEFAULT_ARCHITECTURE_SETTINGS,
        mode: 'incremental',
      });
      const after = opened.db
        .prepare(
          `SELECT e.resolution_status, ts.name AS target_name
           FROM edges e
           JOIN symbols fs ON fs.snapshot_id = e.snapshot_id AND fs.stable_symbol_key = e.from_symbol_key
           LEFT JOIN symbols ts ON ts.snapshot_id = e.snapshot_id AND ts.stable_symbol_key = e.to_symbol_key
           WHERE e.snapshot_id = ? AND fs.file_path = 'docs/guide.md'`,
        )
        .all(second.snapshotId) as Array<{ resolution_status: string; target_name: string | null }>;
      expect(after.some((e) => e.target_name === 'helperThing' && e.resolution_status === 'partially-resolved')).toBe(true);
    } finally {
      opened.close();
    }
  });
});
