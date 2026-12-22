import { describe, it, expect, afterEach } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { analyzeWorkspace, clearProgramCache, moduleSymbolKey } from '../src/analyze.js';

const dirs: string[] = [];
function mk(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}
function write(root: string, rel: string, content: string): string {
  const file = path.join(root, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content, 'utf-8');
  return createHash('sha256').update(content, 'utf-8').digest('hex');
}
afterEach(() => {
  clearProgramCache();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('typescript provider analyze', () => {
  it('emits deterministic syntax symbols and edges without a tsconfig', async () => {
    const root = mk('wai-ts-provider-syntax-');
    const aHash = write(root, 'src/a.ts', 'export function alpha(x: number) { return x + 1; }\n');
    const bHash = write(root, 'src/b.ts', "import { alpha } from './a';\nexport const beta = alpha(1);\n");
    const response = await analyzeWorkspace({
      workspaceId: 'baseline',
      root,
      mode: 'syntax',
      files: [
        { path: 'src/a.ts', contentHash: aHash, language: 'typescript' },
        { path: 'src/b.ts', contentHash: bHash, language: 'typescript' },
      ],
      workspaceFiles: [
        { path: 'src/a.ts', contentHash: aHash, sizeBytes: 48 },
        { path: 'src/b.ts', contentHash: bHash, sizeBytes: 60 },
      ],
      workspaceSetHash: 'set-1',
    });
    expect(response.files).toHaveLength(2);
    const a = response.files.find((f) => f.file === 'src/a.ts')!;
    expect(a.symbols.some((s) => s.kind === 'function' && s.name === 'alpha' && s.exported)).toBe(true);
    expect(a.symbols.find((s) => s.kind === 'module')?.key).toBe(moduleSymbolKey('src/a.ts'));
    const b = response.files.find((f) => f.file === 'src/b.ts')!;
    const edge = b.edges.find((e) => e.relation === 'imports');
    expect(edge?.resolution).toBe('resolved');
    expect(edge?.to.file).toBe('src/a.ts');
    const again = await analyzeWorkspace({
      workspaceId: 'baseline',
      root,
      mode: 'syntax',
      files: [{ path: 'src/a.ts', contentHash: aHash, language: 'typescript' }],
      workspaceFiles: [{ path: 'src/a.ts', contentHash: aHash, sizeBytes: 48 }],
      workspaceSetHash: 'set-1',
    });
    expect(again.files[0]!.symbols).toEqual([...again.files[0]!.symbols]);
    expect(again.files[0]!.symbols.some((s) => s.key === a.symbols.find((x) => x.kind === 'function')?.key)).toBe(true);
  });

  it('emits static-semantic symbols and heritage edges with tsconfig', async () => {
    const root = mk('wai-ts-provider-semantic-');
    write(root, 'tsconfig.json', JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'ESNext' }, include: ['src'] }));
    const typesHash = write(root, 'src/types.ts', 'export interface Greeter { greet(name: string): string; }\n');
    const classHash = write(
      root,
      'src/a.ts',
      "import type { Greeter } from './types';\nexport class A implements Greeter { greet(name: string) { return name; } }\n",
    );
    const files = [
      { path: 'src/types.ts', contentHash: typesHash, language: 'typescript' },
      { path: 'src/a.ts', contentHash: classHash, language: 'typescript' },
    ];
    const response = await analyzeWorkspace({
      workspaceId: 'baseline',
      root,
      mode: 'semantic',
      files,
      workspaceFiles: files.map((f) => ({ path: f.path, contentHash: f.contentHash, sizeBytes: 100 })),
      workspaceSetHash: 'set-2',
    });
    const a = response.files.find((f) => f.file === 'src/a.ts')!;
    expect(a.symbols.some((s) => s.kind === 'class' && s.name === 'A')).toBe(true);
    expect(a.symbols.some((s) => s.kind === 'method' && s.container === 'A')).toBe(true);
    const implementsEdge = a.edges.find((e) => e.relation === 'implements');
    expect(implementsEdge?.resolution).toBe('resolved');
    expect(implementsEdge?.to.file).toBe('src/types.ts');
    const importEdge = a.edges.find((e) => e.relation === 'imports');
    expect(importEdge?.typeOnly).toBe(true);
    const types = response.files.find((f) => f.file === 'src/types.ts')!;
    expect(types.symbols.some((s) => s.kind === 'interface' && s.name === 'Greeter')).toBe(true);
  });

  it('resolves tsconfig paths and still returns syntax symbols for broken files', async () => {
    const root = mk('wai-ts-provider-paths-');
    write(
      root,
      'tsconfig.json',
      JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'ESNext',
          moduleResolution: 'Bundler',
          baseUrl: '.',
          paths: { '@utils/*': ['src/utils/*'] },
        },
        include: ['src'],
      }),
    );
    const mathHash = write(root, 'src/utils/math.ts', 'export function add(a: number, b: number) { return a + b; }\n');
    const mainHash = write(root, 'src/main.ts', "import { add } from '@utils/math';\nexport const x = add(1, 2);\n");
    const brokenHash = write(root, 'src/broken.ts', 'export function broken( {\n');
    const response = await analyzeWorkspace({
      workspaceId: 'baseline',
      root,
      mode: 'semantic',
      files: [
        { path: 'src/utils/math.ts', contentHash: mathHash, language: 'typescript' },
        { path: 'src/main.ts', contentHash: mainHash, language: 'typescript' },
        { path: 'src/broken.ts', contentHash: brokenHash, language: 'typescript' },
      ],
      workspaceFiles: [
        { path: 'src/utils/math.ts', contentHash: mathHash, sizeBytes: 80 },
        { path: 'src/main.ts', contentHash: mainHash, sizeBytes: 80 },
        { path: 'src/broken.ts', contentHash: brokenHash, sizeBytes: 30 },
      ],
      workspaceSetHash: 'set-3',
    });
    const main = response.files.find((f) => f.file === 'src/main.ts')!;
    expect(main.edges.find((e) => e.relation === 'imports')?.resolution).toBe('resolved');
    expect(main.edges.find((e) => e.relation === 'imports')?.to.file).toBe('src/utils/math.ts');
    const broken = response.files.find((f) => f.file === 'src/broken.ts')!;
    expect(broken.status).toBe('partial');
    expect(broken.symbols.some((s) => s.name === 'broken')).toBe(true);
    expect(broken.diagnostics?.length).toBeGreaterThan(0);
  });

  it('marks missing files and workspace escapes without throwing', async () => {
    const root = mk('wai-ts-provider-errors-');
    const response = await analyzeWorkspace({
      workspaceId: 'baseline',
      root,
      mode: 'syntax',
      files: [
        { path: 'src/missing.ts', contentHash: 'abc', language: 'typescript' },
        { path: '../escape.ts', contentHash: 'abc', language: 'typescript' },
      ],
      workspaceFiles: [],
      workspaceSetHash: '',
    });
    expect(response.files.find((f) => f.file === 'src/missing.ts')?.status).toBe('error');
    expect(response.files.find((f) => f.file === '../escape.ts')?.status).toBe('error');
  });
});
