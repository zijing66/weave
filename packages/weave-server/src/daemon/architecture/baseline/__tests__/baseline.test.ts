import { describe, it, expect, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  renderBaselineMarkdown,
  runBaseline,
  scanProjectFiles,
  writeBaselineProposals,
} from '../index.js';

const dirs: string[] = [];
function mk(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'wai-baseline-'));
  dirs.push(dir);
  return dir;
}
function put(root: string, rel: string, content: string): void {
  const file = path.join(root, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content, 'utf-8');
}

function fixture(): string {
  const root = mk();
  put(root, 'package.json', JSON.stringify({ name: 'root', private: true, version: '1.0.0' }, null, 2));
  put(root, 'pnpm-workspace.yaml', 'packages:\n  - "packages/*"\n');
  put(root, 'packages/a/package.json', JSON.stringify({ name: '@wai/a', version: '0.1.0', dependencies: { '@wai/b': 'workspace:*' } }, null, 2));
  put(root, 'packages/b/package.json', JSON.stringify({ name: '@wai/b', version: '0.1.0' }, null, 2));
  put(
    root,
    'packages/a/tsconfig.json',
    `{
  "compilerOptions": {
    "paths": { "@a/*": ["src/*"] }
  },
  "references": [{ "path": "../b" }]
}`,
  );
  put(root, 'packages/b/tsconfig.json', '{ "compilerOptions": {} }');
  put(
    root,
    'packages/a/src/index.ts',
    `import type { Foo } from './types.js';
import { b } from '@a/b';
import x from 'external-pkg';
import { missing } from './missing';
export type { Foo };
console.log(b, x, missing);
`,
  );
  put(root, 'packages/a/src/types.ts', 'export interface Foo { n: number }\n');
  put(root, 'packages/a/src/b.ts', 'export const b = 1;\n');
  put(root, 'packages/b/src/index.ts', 'export const b = 1;\n');
  put(root, 'packages/b/src/b.ts', 'export const b = 1;\n');
  put(root, 'CLAUDE.md', '# Rules\n\n## Architecture\n\n- deps\n');
  put(root, 'docs/ARCHITECTURE.md', '# Overview\n\n## 一、包结构与依赖\n');
  put(root, '.weave/architecture/secret.ts', 'export const secret = 1;\n');
  put(root, 'node_modules/pkg/index.ts', 'export const ignored = 1;\n');
  put(root, 'dist/out.js', 'export default 1;\n');
  return root;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('architecture baseline', () => {
  it('scans packages, tsconfig aliases, imports, docs and module candidates', async () => {
    const root = fixture();
    const report = await runBaseline(root, { now: () => new Date('2026-01-01T00:00:00.000Z') });
    expect(report.schemaVersion).toBe(1);
    expect(report.counts.files).toBeGreaterThan(0);
    expect(report.packages.map((p) => p.name)).toEqual(['root', '@wai/a', '@wai/b']);
    expect(report.packageEdges).toContainEqual(
      expect.objectContaining({
        from: '@wai/a',
        to: '@wai/b',
        kind: 'dependency',
        evidence: expect.objectContaining({ file: 'packages/a/package.json' }),
      }),
    );
    expect(report.packageEdges).toContainEqual(
      expect.objectContaining({ from: '@wai/a', to: '@wai/b', kind: 'tsconfig-reference' }),
    );
    expect(report.tsconfigAliases).toContainEqual(
      expect.objectContaining({ file: 'packages/a/tsconfig.json', alias: '@a/*', targets: ['src/*'] }),
    );
    expect(report.keyFiles.map((k) => k.file)).toContain('packages/a/tsconfig.json');

    const local = report.importEdges.find((e) => e.from === 'packages/a/src/index.ts' && e.specifier === './types.js');
    expect(local).toMatchObject({ resolution: 'resolved', to: 'packages/a/src/types.ts', typeOnly: true });
    expect(local?.evidence.line).toBe(1);
    const alias = report.importEdges.find((e) => e.specifier === '@a/b');
    expect(alias).toMatchObject({ resolution: 'resolved', to: 'packages/a/src/b.ts' });
    const external = report.importEdges.find((e) => e.specifier === 'external-pkg');
    expect(external).toMatchObject({ resolution: 'external', to: null });
    const missing = report.importEdges.find((e) => e.specifier === './missing');
    expect(missing).toMatchObject({ resolution: 'unresolved', to: null });

    expect(report.docRefs.map((d) => d.file)).toEqual(['CLAUDE.md', 'docs/ARCHITECTURE.md']);
    const claude = report.docRefs.find((d) => d.file === 'CLAUDE.md')!;
    expect(claude.headings).toContainEqual({ line: 3, level: 2, text: 'Architecture' });

    expect(report.moduleCandidates.every((c) => c.status === 'proposed')).toBe(true);
    expect(report.moduleCandidates.some((c) => c.root === 'packages/a' && c.fileCount > 0)).toBe(true);
    expect(report.ruleCandidates).toHaveLength(5);
    expect(report.ruleCandidates.every((r) => r.status === 'proposed')).toBe(true);
    expect(report.ruleCandidates[0]!.docRefs[0]).toMatchObject({ file: 'CLAUDE.md', line: 3 });

    expect(report.envProbe.node.version).toBe(process.version);
    expect(report.envProbe.tools.map((t) => t.name)).toEqual(['git', 'npm', 'pnpm']);

    const allFiles = report.importEdges.map((e) => e.from);
    expect(allFiles.some((f) => f.startsWith('.weave/'))).toBe(false);
    expect(allFiles.some((f) => f.startsWith('node_modules/'))).toBe(false);

    expect(renderBaselineMarkdown(report)).toContain('packages/a/src/index.ts:4');
  });

  it('is deterministic for identical input and marks truncation when capped', async () => {
    const root = fixture();
    const now = () => new Date('2026-01-01T00:00:00.000Z');
    const a = await runBaseline(root, { now });
    const b = await runBaseline(root, { now });
    expect(a).toEqual(b);

    const scan = await scanProjectFiles(root, { maxFiles: 2 });
    expect(scan.files).toHaveLength(2);
    expect(scan.truncated).toBe(true);
    const report = await runBaseline(root, { now, maxFiles: 2 });
    expect(report.truncated).toBe(true);
  });

  it('writes proposal drafts without overwriting existing files or creating a cache DB', async () => {
    const root = fixture();
    const report = await runBaseline(root, { now: () => new Date('2026-01-01T00:00:00.000Z') });
    const first = await writeBaselineProposals(root, report);
    expect(first.written.length).toBeGreaterThan(0);
    expect(first.skipped).toEqual([]);
    const moduleFile = first.written.find((f) => f.includes('baseline-module-'))!;
    expect(moduleFile).toBeTruthy();
    const abs = path.join(root, moduleFile);
    const content = readFileSync(abs, 'utf-8');
    expect(content).toContain('projectId: null');
    expect(content).toContain('status: proposed');
    expect(content).toContain('kind: module');
    expect(existsSync(path.join(root, '.weave/architecture/cache'))).toBe(false);
    expect(readFileSync(path.join(root, 'CLAUDE.md'), 'utf-8')).toBe('# Rules\n\n## Architecture\n\n- deps\n');

    writeFileSync(abs, 'sentinel: keep\n', 'utf-8');
    const second = await writeBaselineProposals(root, report);
    expect(second.written).not.toContain(moduleFile);
    expect(second.skipped).toContain(moduleFile);
    expect(readFileSync(abs, 'utf-8')).toBe('sentinel: keep\n');
  });

  it('respects git ignore sources including info/exclude and keeps untracked non-ignored sources', async () => {
    const root = mk();
    const globalIgnoreDir = mk();
    const globalIgnore = path.join(globalIgnoreDir, 'ignore');
    writeFileSync(globalIgnore, 'src/globally.ts\n');
    execFileSync('git', ['init', '-q'], { cwd: root });
    execFileSync('git', ['config', 'core.excludesFile', globalIgnore], { cwd: root });
    put(root, 'src/a.ts', 'export const a = 1;\n');
    put(root, 'src/local.ts', 'export const local = 1;\n');
    put(root, 'src/globally.ts', 'export const global = 1;\n');
    put(root, 'src/sub/.gitignore', 'gen/\n');
    put(root, 'src/sub/gen/x.ts', 'export const generated = 1;\n');
    put(root, 'vendor/ignored-repo/.git/HEAD', 'ref: refs/heads/main\n');
    put(root, 'vendor/ignored-repo/secret.ts', 'export const hidden = 1;\n');
    put(root, 'src/new.ts', 'export const fresh = 1;\n');
    put(root, '.gitignore', 'dist/\n*.log\nvendor/ignored-repo/\n');
    put(root, 'dist/gen.js', 'export const gen = 1;\n');
    put(root, 'debug.log', 'debug\n');
    put(root, '.git/info/exclude', 'src/local.ts\n');
    const scan = await scanProjectFiles(root, { refresh: true });
    expect(scan.files).toContain('src/a.ts');
    expect(scan.files).toContain('src/new.ts');
    expect(scan.files).not.toContain('src/local.ts');
    expect(scan.files).not.toContain('src/globally.ts');
    expect(scan.files).not.toContain('src/sub/gen/x.ts');
    expect(scan.files).not.toContain('vendor/ignored-repo/secret.ts');
    expect(scan.files).not.toContain('dist/gen.js');
    expect(scan.files).not.toContain('debug.log');
  });

  it('reuses cached file listing and refreshes when a new edited file appears', async () => {
    const root = mk();
    execFileSync('git', ['init', '-q'], { cwd: root });
    put(root, 'src/a.ts', 'export const a = 1;\n');
    const first = await scanProjectFiles(root, { refresh: true });
    expect(first.files).toEqual(['src/a.ts']);
    put(root, 'src/new.ts', 'export const added = 1;\n');
    const cached = await scanProjectFiles(root, { changedFiles: ['src/a.ts'] });
    expect(cached.files).toEqual(['src/a.ts']);
    const refreshed = await scanProjectFiles(root, { changedFiles: ['src/new.ts'] });
    expect(refreshed.files).toEqual(['src/a.ts', 'src/new.ts']);
  });

  it('falls back to walking non-git projects and skips the architecture runtime directory', async () => {
    const root = mk();
    put(root, 'src/a.ts', 'export const a = 1;\n');
    put(root, 'src/b.ts', 'export const b = 1;\n');
    put(root, '.weave/architecture/cache/architecture.sqlite', 'binary\0data');
    const report = await runBaseline(root);
    expect(report.counts.files).toBe(2);
    expect(report.importEdges).toEqual([]);
    expect(report.moduleCandidates.some((c) => c.root === 'src' && c.kind === 'directory')).toBe(true);
  });
});
