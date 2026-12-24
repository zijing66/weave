import { describe, it, expect, afterEach } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { analyzeWorkspace, clearProgramCache, moduleSymbolKey, openWorkspace } from '../src/analyze.js';

async function runAnalysis(args: {
  workspaceId?: string;
  root: string;
  mode?: 'syntax' | 'semantic';
  files: Array<{ path: string; contentHash: string; language?: string }>;
  workspaceFiles: Array<{ path: string; contentHash?: string; sizeBytes?: number }>;
  workspaceSetHash?: string;
  options?: { tsconfigPath?: string; includeDiagnostics?: boolean };
}) {
  await openWorkspace({
    workspaceId: args.workspaceId ?? 'baseline',
    root: args.root,
    files: args.workspaceFiles,
    workspaceSetHash: args.workspaceSetHash ?? '',
    reset: true,
    ...(args.options ? { options: args.options } : {}),
  });
  return analyzeWorkspace({
    workspaceId: args.workspaceId ?? 'baseline',
    mode: args.mode,
    files: args.files,
  });
}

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
    const response = await runAnalysis({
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
    const again = await runAnalysis({
      root,
      mode: 'syntax',
      files: [{ path: 'src/a.ts', contentHash: aHash, language: 'typescript' }],
      workspaceFiles: [{ path: 'src/a.ts', contentHash: aHash, sizeBytes: 48 }],
      workspaceSetHash: 'set-1',
    });
    expect(again.files[0]!.symbols).toEqual([...again.files[0]!.symbols]);
    expect(again.files[0]!.symbols.some((s) => s.key === a.symbols.find((x) => x.kind === 'function')?.key)).toBe(true);
  });

  it('extracts express and nestjs routes as registers edges with evidence', async () => {
    const root = mk('wai-ts-provider-routes-');
    const expressHash = write(
      root,
      'src/app.ts',
      "const app = express();\nfunction listUsers(req: any, res: any) {}\napp.get('/users', listUsers);\napp.post('/users', (req: any, res: any) => {});\n",
    );
    const nestHash = write(
      root,
      'src/users.controller.ts',
      "@Controller('users')\nexport class UsersController {\n  @Get(':id')\n  findOne() {}\n  @Post()\n  create() {}\n}\n",
    );
    const files = [
      { path: 'src/app.ts', contentHash: expressHash, language: 'typescript' },
      { path: 'src/users.controller.ts', contentHash: nestHash, language: 'typescript' },
    ];
    const response = await runAnalysis({
      root,
      mode: 'syntax',
      files,
      workspaceFiles: files.map((f) => ({ path: f.path, contentHash: f.contentHash, sizeBytes: 120 })),
      workspaceSetHash: 'set-routes',
    });
    const app = response.files.find((f) => f.file === 'src/app.ts')!;
    const expressRoute = app.edges.find((e) => e.relation === 'registers' && e.metadata?.route);
    expect(expressRoute?.metadata?.route).toEqual({ framework: 'express', method: 'GET', path: '/users' });
    expect(expressRoute?.resolution).toBe('resolved');
    expect(expressRoute?.to.symbolKey).toBe(app.symbols.find((s) => s.name === 'listUsers')?.key);
    expect(expressRoute?.evidence).toMatchObject({ file: 'src/app.ts', line: 3 });
    expect(app.edges.filter((e) => e.relation === 'registers')).toHaveLength(1);

    const nest = response.files.find((f) => f.file === 'src/users.controller.ts')!;
    const nestRoutes = nest.edges.filter((e) => e.relation === 'registers');
    expect(nestRoutes).toHaveLength(2);
    expect(nestRoutes[0]?.metadata?.route).toEqual({ framework: 'nestjs', method: 'GET', path: '/users/:id' });
    expect(nestRoutes[0]?.to.symbolKey).toBe(nest.symbols.find((s) => s.qualifiedName === 'UsersController.findOne')?.key);
    expect(nestRoutes[1]?.metadata?.route).toEqual({ framework: 'nestjs', method: 'POST', path: '/users' });
  });

  it('resolves nested tsconfig aliases and workspace package source declarations', async () => {
    const root = mk('wai-ts-provider-workspace-');
    write(
      root,
      'packages/lib/package.json',
      JSON.stringify({
        name: '@demo/lib',
        version: '1.0.0',
        types: './dist/index.d.ts',
        exports: { '.': { types: './dist/index.d.ts', import: './dist/index.js' } },
      }),
    );
    write(root, 'packages/lib/dist/index.d.ts', 'export declare function libFn(x: number): number;\n');
    const libHash = write(root, 'packages/lib/src/index.ts', 'export function libFn(x: number) { return x + 1; }\n');
    mkdirSync(path.join(root, 'node_modules/@demo'), { recursive: true });
    symlinkSync(path.join(root, 'packages/lib'), path.join(root, 'node_modules/@demo/lib'), 'junction');
    const config = JSON.stringify({
      compilerOptions: {
        target: 'ES2022',
        module: 'ESNext',
        moduleResolution: 'Bundler',
        baseUrl: '.',
        paths: { '@/*': ['src/*'] },
      },
    });
    write(root, 'packages/web/tsconfig.json', config);
    const utilHash = write(root, 'packages/web/src/util.ts', 'export function helper() { return 2; }\n');
    const mainHash = write(
      root,
      'packages/web/src/main.ts',
      "import { libFn } from '@demo/lib';\nimport { helper } from '@/util';\nexport const total = libFn(1) + helper();\n",
    );
    const response = await runAnalysis({
      root,
      mode: 'semantic',
      files: [
        { path: 'packages/lib/src/index.ts', contentHash: libHash, language: 'typescript' },
        { path: 'packages/web/src/util.ts', contentHash: utilHash, language: 'typescript' },
        { path: 'packages/web/src/main.ts', contentHash: mainHash, language: 'typescript' },
      ],
      workspaceFiles: [
        { path: 'packages/lib/src/index.ts', contentHash: libHash, sizeBytes: 60 },
        { path: 'packages/web/tsconfig.json', contentHash: 'cfg', sizeBytes: config.length },
        { path: 'packages/web/src/util.ts', contentHash: utilHash, sizeBytes: 40 },
        { path: 'packages/web/src/main.ts', contentHash: mainHash, sizeBytes: 120 },
      ],
      workspaceSetHash: 'set-workspace',
    });
    const main = response.files.find((f) => f.file === 'packages/web/src/main.ts')!;
    const imports = main.edges.filter((e) => e.relation === 'imports');
    expect(imports.find((e) => e.to.file === 'packages/lib/src/index.ts')?.resolution).toBe('resolved');
    expect(imports.find((e) => e.to.file === 'packages/web/src/util.ts')?.resolution).toBe('resolved');
    const calls = main.edges.filter((e) => e.relation === 'calls');
    expect(calls.some((e) => e.resolution === 'resolved' && e.to.file === 'packages/lib/src/index.ts')).toBe(true);
    expect(calls.some((e) => e.resolution === 'resolved' && e.to.file === 'packages/web/src/util.ts')).toBe(true);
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
    const response = await runAnalysis({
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
    const response = await runAnalysis({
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

  it('cold incremental analyzes requested roots with a scoped semantic program', async () => {
    const root = mk('wai-ts-provider-cold-');
    const aHash = write(root, 'src/a.ts', 'export function alpha(x: number) { return x + 1; }\n');
    const bHash = write(root, 'src/b.ts', "import { alpha } from './a';\nexport const beta = alpha(1);\n");
    const cHash = write(root, 'src/c.ts', 'export function gamma() { return 1; }\n');
    const dHash = write(root, 'src/d.ts', "import { gamma } from './c';\nexport const delta = gamma();\n");
    const workspaceFiles = [
      { path: 'src/a.ts', contentHash: aHash, sizeBytes: 48 },
      { path: 'src/b.ts', contentHash: bHash, sizeBytes: 60 },
      { path: 'src/c.ts', contentHash: cHash, sizeBytes: 40 },
      { path: 'src/d.ts', contentHash: dHash, sizeBytes: 48 },
    ];
    clearProgramCache();
    await openWorkspace({
      workspaceId: 'baseline',
      root,
      files: workspaceFiles,
      workspaceSetHash: 'cold-set',
      reset: false,
    });
    const first = await analyzeWorkspace({
      workspaceId: 'baseline',
      mode: 'semantic',
      files: [{ path: 'src/b.ts', contentHash: bHash, language: 'typescript' }],
    });
    const b = first.files[0]!;
    expect(b.edges.find((e) => e.relation === 'imports')?.resolution).toBe('resolved');
    expect(b.edges.find((e) => e.relation === 'calls')?.resolution).toBe('resolved');
    const second = await analyzeWorkspace({
      workspaceId: 'baseline',
      mode: 'semantic',
      files: [{ path: 'src/d.ts', contentHash: dHash, language: 'typescript' }],
    });
    const d = second.files[0]!;
    expect(d.edges.find((e) => e.relation === 'imports')?.resolution).toBe('resolved');
    expect(d.edges.find((e) => e.relation === 'calls')?.resolution).toBe('resolved');
  });

  it('collects nested function symbols and attributes calls to their enclosing function', async () => {
    const root = mk('wai-ts-provider-nested-');
    write(root, 'tsconfig.json', JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'ESNext' }, include: ['src'] }));
    const zoomHash = write(
      root,
      'src/zoom.ts',
      [
        'declare function useCallback<T>(fn: T, deps: unknown[]): T;',
        'export function helper() { return 1; }',
        'export function useZoom() {',
        '  const clamp = (x: number) => x;',
        '  const clampView = () => clamp(1);',
        '  function helper() {',
        '    return clampView();',
        '  }',
        '  return helper;',
        '}',
        'export function useThing() {',
        '  const inner = useCallback(() => helper(), []);',
        '  return inner;',
        '}',
        'export function useShorthand() {',
        '  const inner = () => 1;',
        '  return { inner };',
        '}',
      ].join(String.fromCharCode(10)),
    );
    const response = await runAnalysis({
      root,
      mode: 'semantic',
      files: [{ path: 'src/zoom.ts', contentHash: zoomHash, language: 'typescript' }],
      workspaceFiles: [
        { path: 'src/zoom.ts', contentHash: zoomHash, sizeBytes: 400 },
        { path: 'tsconfig.json', contentHash: 'cfg', sizeBytes: 90 },
      ],
      workspaceSetHash: 'set-nested',
    });
    const file = response.files.find((f) => f.file === 'src/zoom.ts')!;
    const byQualified = (name: string) => file.symbols.find((s) => s.qualifiedName === name);
    expect(byQualified('useZoom.clamp')).toMatchObject({ kind: 'variable', container: 'useZoom' });
    expect(byQualified('useZoom.clampView')).toMatchObject({ kind: 'variable', container: 'useZoom' });
    expect(byQualified('useZoom.helper')).toMatchObject({ kind: 'function', container: 'useZoom' });
    expect(byQualified('useThing.inner')).toMatchObject({ kind: 'variable', container: 'useThing' });
    expect(file.symbols.filter((s) => s.name === 'helper')).toHaveLength(2);

    const calls = file.edges.filter((e) => e.relation === 'calls');
    const clampKey = byQualified('useZoom.clamp')!.key;
    const clampViewKey = byQualified('useZoom.clampView')!.key;
    const nestedHelperKey = byQualified('useZoom.helper')!.key;
    const innerKey = byQualified('useThing.inner')!.key;
    const topHelperKey = byQualified('helper')!.key;
    expect(calls.some((e) => e.resolution === 'resolved' && e.from.symbolKey === clampViewKey && e.to.symbolKey === clampKey)).toBe(true);
    expect(calls.some((e) => e.resolution === 'resolved' && e.from.symbolKey === nestedHelperKey && e.to.symbolKey === clampViewKey)).toBe(true);
    expect(calls.some((e) => e.resolution === 'resolved' && e.from.symbolKey === innerKey && e.to.symbolKey === topHelperKey)).toBe(true);
    expect(calls.some((e) => e.from.symbolKey === file.symbols.find((s) => s.kind === 'module')!.key)).toBe(false);
    const shorthandFnKey = byQualified('useShorthand')!.key;
    const shorthandInnerKey = byQualified('useShorthand.inner')!.key;
    expect(
      file.edges.some(
        (e) =>
          e.relation === 'references' &&
          e.from.symbolKey === shorthandFnKey &&
          e.to.symbolKey === shorthandInnerKey,
      ),
    ).toBe(true);
  });

  it('marks missing files and workspace escapes without throwing', async () => {
    const root = mk('wai-ts-provider-errors-');
    const response = await runAnalysis({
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
