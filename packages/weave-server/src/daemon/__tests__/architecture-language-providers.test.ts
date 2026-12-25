import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildArchitectureSnapshot } from '../architecture/index/pipeline.js';
import { openArchitectureDatabase } from '../architecture/persistence/database.js';
import { DEFAULT_ARCHITECTURE_SETTINGS } from '../settings/schema.js';
import { withTsProvider } from './provider-fixture.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../..');

let savedDataDir: string | undefined;
let isolatedDataDir: string | undefined;

beforeEach(() => {
  savedDataDir = process.env.WEAVE_DATA_DIR;
  isolatedDataDir = mkdtempSync(path.join(tmpdir(), 'wai-ts-lang-data-'));
  process.env.WEAVE_DATA_DIR = isolatedDataDir;
});

afterEach(() => {
  if (savedDataDir === undefined) delete process.env.WEAVE_DATA_DIR;
  else process.env.WEAVE_DATA_DIR = savedDataDir;
  if (isolatedDataDir) rmSync(isolatedDataDir, { recursive: true, force: true, maxRetries: 5 });
  isolatedDataDir = undefined;
});

function write(root: string, rel: string, content: string): void {
  const file = path.join(root, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content, 'utf-8');
}

function dataSnapshotId(db: { prepare: (sql: string) => { get: (...args: unknown[]) => unknown } }, snapshotId: string): string {
  const row = db
    .prepare('SELECT COALESCE(storage_snapshot_id, snapshot_id) AS id FROM index_snapshots WHERE snapshot_id = ?')
    .get(snapshotId) as { id?: string } | undefined;
  return row?.id ?? snapshotId;
}

describe('tree-sitter language providers', () => {
  it('routes multi-language syntax providers through the pipeline with unresolved call candidates', { timeout: 30_000 }, async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'wai-ts-lang-project-'));
    const cacheRoot = mkdtempSync(path.join(tmpdir(), 'wai-ts-lang-cache-'));
    try {
      write(
        root,
        'src/app.py',
        'from .util import helper, unique_helper, helper as aliased_helper\nfrom . import util as u\ndef run_imports():\n    return u.helper() + aliased_helper()\nclass Greeter:\n    def greet(self):\n        return helper() + unique_helper()\n\ndef outer():\n    def inner():\n        return unique_helper()\n    return inner()\n\ndef run():\n    return Greeter().greet()\n',
      );
      write(root, 'src/util.py', 'def helper():\n    return 1\ndef unique_helper():\n    return 2\n');
      write(root, 'src/other.py', 'def helper():\n    return 3\n');
      write(root, 'service/main.go', 'package main\nimport "fmt"\nfunc Run() string { return fmt.Sprint(1) }\n');
      write(root, 'src/view.tsx', 'export function View() { return <div />; }\n');
      write(root, 'script/run.rb', "require 'json'\nclass Runner\n  def run\n    helper\n  end\nend\n");
      write(
        root,
        'rust/extract.rs',
        'pub struct ResultBox { pub value: i32 }\nimpl ResultBox {\n    pub fn new() -> ResultBox { ResultBox { value: 1 } }\n}\npub fn make_box() -> ResultBox { ResultBox { value: 1 } }\npub fn holder() -> Vec<i32> { Vec::new() }\npub fn skipped_result() -> i32 { 1 }\npub fn dup() -> i32 { 1 }\n',
      );
      write(root, 'rust/main.rs', 'pub fn dup() -> i32 { 2 }\nfn main() { let _ = skipped_result(); let _ = dup(); }\n');
      write(
        root,
        'src/Local.cs',
        'namespace Demo {\n  public class Runner {\n    public int Run() {\n      int helper() { return 1; }\n      return helper();\n    }\n  }\n}\n',
      );
      const opened = openArchitectureDatabase(path.join(cacheRoot, 'architecture.sqlite'));
      try {
        const settings = {
          ...DEFAULT_ARCHITECTURE_SETTINGS,
          providers: {
            ...DEFAULT_ARCHITECTURE_SETTINGS.providers,
            extraPaths: [
              path.join(repoRoot, 'packages/weave-provider-tree-sitter-python'),
              path.join(repoRoot, 'packages/weave-provider-tree-sitter-go'),
              path.join(repoRoot, 'packages/weave-provider-tree-sitter-typescript'),
              path.join(repoRoot, 'packages/weave-provider-tree-sitter-ruby'),
              path.join(repoRoot, 'packages/weave-provider-tree-sitter-rust'),
              path.join(repoRoot, 'packages/weave-provider-tree-sitter-csharp'),
            ],
          },
        };
        const result = await buildArchitectureSnapshot(opened.db, {
          projectId: 1,
          projectRoot: root,
          settings,
          mode: 'full',
        });
        const files = opened.db
          .prepare('SELECT file_path, language FROM snapshot_files WHERE snapshot_id = ? ORDER BY file_path')
          .all(result.snapshotId) as Array<{ file_path: string; language: string | null }>;
        expect(files.find((f) => f.file_path === 'src/app.py')?.language).toBe('python');
        expect(files.find((f) => f.file_path === 'service/main.go')?.language).toBe('go');
        expect(files.find((f) => f.file_path === 'src/view.tsx')?.language).toBe('typescript');
        expect(files.find((f) => f.file_path === 'script/run.rb')?.language).toBe('ruby');

        const pythonSymbols = opened.db
          .prepare(
            "SELECT name, kind, qualified_name, analysis_level FROM symbols WHERE snapshot_id = ? AND file_path = 'src/app.py' ORDER BY name",
          )
          .all(result.snapshotId) as Array<{ name: string; kind: string; qualified_name: string | null; analysis_level: string }>;
        expect(pythonSymbols.some((s) => s.name === 'Greeter' && s.kind === 'class')).toBe(true);
        expect(pythonSymbols.some((s) => s.name === 'greet' && s.kind === 'method')).toBe(true);
        expect(pythonSymbols.some((s) => s.name === 'run' && s.kind === 'function')).toBe(true);
        expect(pythonSymbols.find((s) => s.qualified_name === 'outer.inner')).toMatchObject({ name: 'inner', kind: 'function' });
        expect(pythonSymbols.every((s) => s.analysis_level === 'syntax')).toBe(true);
        const pythonInnerContainer = opened.db
          .prepare(
            `SELECT json_extract(ss.details_json, '$.container') AS container
             FROM symbol_sources ss
             JOIN symbols s ON s.snapshot_id = ss.snapshot_id AND s.stable_symbol_key = ss.symbol_key
             WHERE ss.snapshot_id = ? AND s.file_path = 'src/app.py' AND s.qualified_name = 'outer.inner'`,
          )
          .get(result.snapshotId) as { container: string | null } | undefined;
        expect(pythonInnerContainer?.container).toBe('outer');

        const csharpSymbols = opened.db
          .prepare("SELECT name, kind, qualified_name FROM symbols WHERE snapshot_id = ? AND file_path = 'src/Local.cs'")
          .all(result.snapshotId) as Array<{ name: string; kind: string; qualified_name: string | null }>;
        expect(csharpSymbols.some((s) => s.qualified_name === 'Demo.Runner.Run.helper' && s.kind === 'function')).toBe(true);
        const csharpHelperContainer = opened.db
          .prepare(
            `SELECT json_extract(ss.details_json, '$.container') AS container
             FROM symbol_sources ss
             JOIN symbols s ON s.snapshot_id = ss.snapshot_id AND s.stable_symbol_key = ss.symbol_key
             WHERE ss.snapshot_id = ? AND s.file_path = 'src/Local.cs' AND s.qualified_name = 'Demo.Runner.Run.helper'`,
          )
          .get(result.snapshotId) as { container: string | null } | undefined;
        expect(csharpHelperContainer?.container).toBe('Demo.Runner.Run');

        const goSymbols = opened.db
          .prepare("SELECT name, kind FROM symbols WHERE snapshot_id = ? AND file_path = 'service/main.go'")
          .all(result.snapshotId) as Array<{ name: string; kind: string }>;
        expect(goSymbols.some((s) => s.name === 'Run' && s.kind === 'function')).toBe(true);

        const tsSymbols = opened.db
          .prepare("SELECT name, kind FROM symbols WHERE snapshot_id = ? AND file_path = 'src/view.tsx'")
          .all(result.snapshotId) as Array<{ name: string; kind: string }>;
        expect(tsSymbols.some((s) => s.name === 'View' && s.kind === 'function')).toBe(true);

        const rubySymbols = opened.db
          .prepare("SELECT name, kind FROM symbols WHERE snapshot_id = ? AND file_path = 'script/run.rb'")
          .all(result.snapshotId) as Array<{ name: string; kind: string }>;
        expect(rubySymbols.some((s) => s.name === 'Runner' && s.kind === 'class')).toBe(true);
        expect(rubySymbols.some((s) => s.name === 'run' && s.kind === 'method')).toBe(true);

        const edges = opened.db
          .prepare(
            `SELECT e.relation, e.resolution_status, e.to_ref, e.origin, ev.analysis_level, s.name AS from_name, ts.file_path AS to_file
             FROM edges e
             JOIN symbols s ON s.snapshot_id = e.snapshot_id AND s.stable_symbol_key = e.from_symbol_key
             LEFT JOIN symbols ts ON ts.snapshot_id = e.snapshot_id AND ts.stable_symbol_key = e.to_symbol_key
             LEFT JOIN evidence ev ON ev.snapshot_id = e.snapshot_id AND ev.evidence_id = e.evidence_id
             WHERE e.snapshot_id = ? AND s.file_path = 'src/app.py'`,
          )
          .all(result.snapshotId) as Array<{
          relation: string;
          resolution_status: string;
          to_ref: string | null;
          origin: string;
          analysis_level: string;
          from_name: string;
          to_file: string | null;
        }>;
        expect(edges.some((e) => e.relation === 'imports')).toBe(true);
        expect(edges.some((e) => e.relation === 'calls')).toBe(true);
        expect(edges.every((e) => e.origin === 'ast' && e.analysis_level === 'syntax')).toBe(true);
        const calls = edges.filter((e) => e.relation === 'calls');
        expect(calls.find((e) => e.to_ref === 'helper')).toMatchObject({
          resolution_status: 'partially-resolved',
          to_file: 'src/util.py',
        });
        expect(calls.find((e) => e.to_ref === 'aliased_helper')).toMatchObject({
          resolution_status: 'partially-resolved',
          to_file: 'src/util.py',
        });
        expect(calls.find((e) => e.from_name === 'run_imports' && e.to_ref?.endsWith('.helper'))).toMatchObject({
          resolution_status: 'partially-resolved',
          to_file: 'src/util.py',
        });
        const greetCalls = calls.filter((e) => e.to_ref?.includes('greet'));
        expect(greetCalls.length).toBeGreaterThan(0);
        expect(greetCalls.every((e) => e.resolution_status === 'unresolved')).toBe(true);
        expect(calls.find((e) => e.to_ref === 'unique_helper')).toMatchObject({
          resolution_status: 'partially-resolved',
          to_file: 'src/util.py',
        });
        expect(calls.some((e) => e.from_name === 'inner' && e.to_ref === 'unique_helper')).toBe(true);

        const rustCalls = opened.db
          .prepare(
            `SELECT e.resolution_status, e.to_ref, ts.file_path AS to_file
             FROM edges e
             JOIN symbols s ON s.snapshot_id = e.snapshot_id AND s.stable_symbol_key = e.from_symbol_key
             LEFT JOIN symbols ts ON ts.snapshot_id = e.snapshot_id AND ts.stable_symbol_key = e.to_symbol_key
             WHERE e.snapshot_id = ? AND s.file_path = 'rust/main.rs' AND e.relation = 'calls'`,
          )
          .all(result.snapshotId) as Array<{ resolution_status: string; to_ref: string | null; to_file: string | null }>;
        expect(rustCalls).toContainEqual({
          resolution_status: 'partially-resolved',
          to_ref: 'skipped_result',
          to_file: 'rust/extract.rs',
        });
        expect(rustCalls).toContainEqual({
          resolution_status: 'partially-resolved',
          to_ref: 'dup',
          to_file: 'rust/main.rs',
        });
        const extractCalls = opened.db
          .prepare(
            `SELECT e.resolution_status, e.to_ref, ts.file_path AS to_file
             FROM edges e
             JOIN symbols s ON s.snapshot_id = e.snapshot_id AND s.stable_symbol_key = e.from_symbol_key
             LEFT JOIN symbols ts ON ts.snapshot_id = e.snapshot_id AND ts.stable_symbol_key = e.to_symbol_key
             WHERE e.snapshot_id = ? AND s.file_path = 'rust/extract.rs' AND e.relation = 'calls'`,
          )
          .all(result.snapshotId) as Array<{ resolution_status: string; to_ref: string | null; to_file: string | null }>;
        expect(extractCalls).toContainEqual({
          resolution_status: 'unresolved',
          to_ref: 'Vec::new',
          to_file: null,
        });
        const rustInstantiates = opened.db
          .prepare(
            `SELECT e.resolution_status, e.to_ref, ts.file_path AS to_file, ts.kind AS to_kind
             FROM edges e
             JOIN symbols s ON s.snapshot_id = e.snapshot_id AND s.stable_symbol_key = e.from_symbol_key
             LEFT JOIN symbols ts ON ts.snapshot_id = e.snapshot_id AND ts.stable_symbol_key = e.to_symbol_key
             WHERE e.snapshot_id = ? AND s.file_path = 'rust/extract.rs' AND e.relation = 'instantiates'`,
          )
          .all(result.snapshotId) as Array<{
          resolution_status: string;
          to_ref: string | null;
          to_file: string | null;
          to_kind: string | null;
        }>;
        expect(rustInstantiates).toContainEqual({
          resolution_status: 'partially-resolved',
          to_ref: 'ResultBox',
          to_file: 'rust/extract.rs',
          to_kind: 'class',
        });
      } finally {
        opened.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5 });
      rmSync(cacheRoot, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  it('records unresolved references and definition deltas and invalidates consumers on target changes', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'wai-unresolved-project-'));
    const cacheRoot = mkdtempSync(path.join(tmpdir(), 'wai-unresolved-cache-'));
    try {
      write(root, 'src/app.py', 'from .util import helper\ndef run():\n    return helper()\n');
      write(root, 'src/util.py', 'def helper():\n    return 1\n');
      write(root, 'src/other.py', 'def other():\n    return 2\n');
      const opened = openArchitectureDatabase(path.join(cacheRoot, 'architecture.sqlite'));
      try {
        const settings = {
          ...DEFAULT_ARCHITECTURE_SETTINGS,
          providers: {
            ...DEFAULT_ARCHITECTURE_SETTINGS.providers,
            extraPaths: [path.join(repoRoot, 'packages/weave-provider-tree-sitter-python')],
          },
        };
        const first = await buildArchitectureSnapshot(opened.db, {
          projectId: 1,
          projectRoot: root,
          settings,
          mode: 'full',
        });
        const unresolved = opened.db
          .prepare(
            `SELECT relation, ref_name, status, module_specifier FROM unresolved_refs
             WHERE snapshot_id = ? AND from_file = 'src/app.py' AND relation = 'calls'`,
          )
          .all(first.snapshotId) as Array<{
          relation: string;
          ref_name: string;
          status: string;
          module_specifier: string | null;
        }>;
        expect(unresolved.some((r) => r.ref_name === 'helper' && r.status === 'pending')).toBe(true);

        write(root, 'src/util.py', 'def helper():\n    return 1\ndef extra():\n    return 2\n');
        const second = await buildArchitectureSnapshot(opened.db, {
          projectId: 1,
          projectRoot: root,
          settings,
          mode: 'incremental',
        });
        expect(second.snapshotId).not.toBe(first.snapshotId);
        expect(second.stats.filesParsed).toBeGreaterThanOrEqual(2);
        expect(second.stats.filesReused).toBe(1);
        const delta = opened.db
          .prepare(
            `SELECT kind, changed_symbol_names_json FROM definition_deltas
             WHERE snapshot_id = ? AND file_path = 'src/util.py'`,
          )
          .get(second.snapshotId) as { kind: string; changed_symbol_names_json: string } | undefined;
        expect(delta?.kind).toBe('modified');
        expect(delta?.changed_symbol_names_json).toContain('extra');

        const secondUnresolved = opened.db
          .prepare(
            "SELECT COUNT(*) AS n FROM unresolved_refs WHERE snapshot_id = ? AND from_file = 'src/app.py'",
          )
          .get(dataSnapshotId(opened.db, second.snapshotId)) as { n: number };
        expect(Number(secondUnresolved.n)).toBeGreaterThan(0);

        rmSync(path.join(root, 'src/util.py'));
        const third = await buildArchitectureSnapshot(opened.db, {
          projectId: 1,
          projectRoot: root,
          settings,
          mode: 'incremental',
        });
        expect(third.stats.filesParsed).toBeGreaterThanOrEqual(1);
        expect(third.stats.filesReused).toBe(1);
        const deleted = opened.db
          .prepare(
            `SELECT kind, changed_symbol_names_json FROM definition_deltas
             WHERE snapshot_id = ? AND file_path = 'src/util.py'`,
          )
          .get(third.snapshotId) as { kind: string; changed_symbol_names_json: string } | undefined;
        expect(deleted?.kind).toBe('deleted');
        expect(deleted?.changed_symbol_names_json).toContain('helper');
      } finally {
        opened.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5 });
      rmSync(cacheRoot, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  it('downgrades reused cross-file resolved edges when the target file is deleted', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'wai-stale-edge-project-'));
    const cacheRoot = mkdtempSync(path.join(tmpdir(), 'wai-stale-edge-cache-'));
    try {
      write(root, 'src/a.ts', "import { b } from './b';\nexport const a = b;\n");
      write(root, 'src/b.ts', 'export const b = 1;\n');
      const opened = openArchitectureDatabase(path.join(cacheRoot, 'architecture.sqlite'));
      try {
        const settings = withTsProvider(DEFAULT_ARCHITECTURE_SETTINGS);
        const first = await buildArchitectureSnapshot(opened.db, {
          projectId: 1,
          projectRoot: root,
          settings,
          mode: 'full',
        });
        const resolvedBefore = opened.db
          .prepare(
            "SELECT COUNT(*) AS n FROM edges WHERE snapshot_id = ? AND relation = 'imports' AND resolution_status = 'resolved'",
          )
          .get(first.snapshotId) as { n: number };
        expect(Number(resolvedBefore.n)).toBeGreaterThan(0);
        rmSync(path.join(root, 'src/b.ts'));
        const second = await buildArchitectureSnapshot(opened.db, {
          projectId: 1,
          projectRoot: root,
          settings,
          mode: 'incremental',
        });
        expect(second.snapshotId).not.toBe(first.snapshotId);
        const stale = opened.db
          .prepare(
            "SELECT COUNT(*) AS n FROM edges WHERE snapshot_id = ? AND relation = 'imports' AND resolution_status = 'resolved'",
          )
          .get(dataSnapshotId(opened.db, second.snapshotId)) as { n: number };
        expect(Number(stale.n)).toBe(0);
      } finally {
        opened.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5 });
      rmSync(cacheRoot, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  it('links cross-language explicit contracts only when the declared key is present in both symbols', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'wai-explicit-contract-'));
    const cacheRoot = mkdtempSync(path.join(tmpdir(), 'wai-explicit-contract-cache-'));
    try {
      write(root, 'package.json', JSON.stringify({ name: 'explicit-contract-fixture', version: '1.0.0' }));
      write(
        root,
        'tsconfig.json',
        JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'ESNext' }, include: ['src'] }),
      );
      write(root, 'src/client.ts', "export function sendAnalyze() {\n  return request({ method: 'analyze' });\n}\n");
      write(root, 'src/handler.rs', 'pub fn handle(req: &str) {\n    if req == "analyze" {\n        run();\n    }\n}\n');
      const settings = withTsProvider({
        ...DEFAULT_ARCHITECTURE_SETTINGS,
        providers: {
          ...DEFAULT_ARCHITECTURE_SETTINGS.providers,
          extraPaths: [path.join(repoRoot, 'packages/weave-provider-tree-sitter-rust')],
        },
      });
      const contractText = (key: string) =>
        [
          'schemaVersion: 1',
          'contracts:',
          '  - schemaVersion: 1',
          '    id: ipc-analyze',
          '    name: analyze ipc',
          '    description: explicit jsonrpc contract',
          '    spec:',
          '      kind: explicit-contract',
          '      contractKind: jsonrpc-method',
          `      key: ${key}`,
          '      from: src/client.ts#sendAnalyze',
          '      to: src/handler.rs#handle',
          '    status: approved',
          '    docRefs: []',
          '    evidenceRefs: []',
          '    revision: 1',
          '    createdAt: "2026-12-25T00:00:00.000Z"',
          '    updatedAt: "2026-12-25T00:00:00.000Z"',
          '',
        ].join('\n');
      const opened = openArchitectureDatabase(path.join(cacheRoot, 'architecture.sqlite'));
      try {
        const inferredEdges = (snapshotId: string) =>
          opened.db
            .prepare(
              `SELECT e.relation, e.origin, e.confidence, e.resolution_status, e.metadata_json
               FROM edges e
               JOIN symbols s ON s.snapshot_id = e.snapshot_id AND s.stable_symbol_key = e.from_symbol_key
               JOIN symbols t ON t.snapshot_id = e.snapshot_id AND t.stable_symbol_key = e.to_symbol_key
               WHERE e.snapshot_id = ? AND e.origin = 'inferred'
                 AND s.file_path = 'src/client.ts' AND s.name = 'sendAnalyze'
                 AND t.file_path = 'src/handler.rs' AND t.name = 'handle'`,
            )
            .all(dataSnapshotId(opened.db, snapshotId)) as Array<{
            relation: string;
            origin: string;
            confidence: number;
            resolution_status: string;
            metadata_json: string | null;
          }>;
        const withoutContract = await buildArchitectureSnapshot(opened.db, {
          projectId: 1,
          projectRoot: root,
          settings,
          mode: 'full',
        });
        expect(inferredEdges(withoutContract.snapshotId)).toHaveLength(0);

        write(root, '.weave/architecture/contracts/ipc-analyze.yaml', contractText('analyze'));
        const withContract = await buildArchitectureSnapshot(opened.db, {
          projectId: 1,
          projectRoot: root,
          settings,
          mode: 'full',
        });
        const edges = inferredEdges(withContract.snapshotId);
        expect(edges).toHaveLength(1);
        expect(edges[0]).toMatchObject({
          relation: 'calls',
          origin: 'inferred',
          confidence: 0.8,
          resolution_status: 'partially-resolved',
        });
        expect(JSON.parse(edges[0]!.metadata_json ?? '{}')).toMatchObject({
          explicitContract: {
            contractId: 'ipc-analyze',
            contractKind: 'jsonrpc-method',
            key: 'analyze',
            fromKeyLine: 2,
            toKeyLine: 2,
          },
        });

        write(root, '.weave/architecture/contracts/ipc-analyze.yaml', contractText('analyze-missing'));
        const withoutKey = await buildArchitectureSnapshot(opened.db, {
          projectId: 1,
          projectRoot: root,
          settings,
          mode: 'full',
        });
        expect(inferredEdges(withoutKey.snapshotId)).toHaveLength(0);
      } finally {
        opened.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5 });
      rmSync(cacheRoot, { recursive: true, force: true, maxRetries: 5 });
    }
  });
});
