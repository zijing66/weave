import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertNoProviderInUmbrella, manifestGaps, prebuildDirsToPrune, resolvePackTargetPlatform } from './pack-weave.mjs';

test('resolvePackTargetPlatform 默认 = 当前平台', () => {
  assert.equal(resolvePackTargetPlatform(undefined, 'win32', 'x64'), 'win32-x64');
});

test('resolvePackTargetPlatform 显式与 all', () => {
  assert.equal(resolvePackTargetPlatform('darwin-arm64'), 'darwin-arm64');
  assert.equal(resolvePackTargetPlatform('all'), 'all');
  assert.equal(resolvePackTargetPlatform(' auto ', 'linux', 'arm64'), 'linux-arm64');
  assert.throws(() => resolvePackTargetPlatform('nonsense'));
});

test('prebuildDirsToPrune 只删非目标平台前缀', () => {
  const dirs = ['win32-x64', 'win32-arm64', 'darwin-arm64', 'darwin-x64', 'linux-x64', 'linux-arm64', 'readme.md'];
  assert.deepEqual(prebuildDirsToPrune(dirs, 'win32-x64'), ['darwin-arm64', 'darwin-x64', 'linux-x64', 'linux-arm64']);
  assert.deepEqual(prebuildDirsToPrune(dirs, 'all'), []);
});

test('prebuildDirsToPrune 非法名不删、no-op', () => {
  assert.deepEqual(prebuildDirsToPrune(['weird'], 'win32-x64'), []);
  assert.deepEqual(prebuildDirsToPrune([], 'win32-x64'), []);
});

test('manifestGaps：main/types/bin/exports 指到的文件缺了就报，齐了返回空', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pack-gap-'));
  try {
    mkdirSync(path.join(dir, 'dist'), { recursive: true });
    writeFileSync(path.join(dir, 'dist', 'index.js'), '');
    writeFileSync(path.join(dir, 'dist', 'index.d.ts'), '');
    writeFileSync(path.join(dir, 'cli.js'), '');
    const full = {
      main: 'dist/index.js',
      types: 'dist/index.d.ts',
      bin: { weave: 'cli.js' },
      exports: { '.': { import: 'dist/index.js', default: 'dist/index.js' } },
    };
    assert.deepEqual(manifestGaps(full, dir), []);
    // types 文件没拷出来（tsc 不产 .d.ts 的那类漏）→ 报缺
    rmSync(path.join(dir, 'dist', 'index.d.ts'), { force: true });
    assert.deepEqual(manifestGaps(full, dir), ['dist/index.d.ts']);
    // bin 缺
    rmSync(path.join(dir, 'cli.js'), { force: true });
    assert.deepEqual(manifestGaps(full, dir), ['dist/index.d.ts', 'cli.js']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('manifestGaps：exports 的 development 条件（本地直引 src）不算漏拷', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pack-gap-dev-'));
  try {
    mkdirSync(path.join(dir, 'dist'), { recursive: true });
    writeFileSync(path.join(dir, 'dist', 'index.js'), '');
    const manifest = {
      exports: {
        '.': { types: 'dist/index.d.ts', development: './src/index.ts', import: 'dist/index.js' },
        './harness': { development: './src/harness.ts', import: 'dist/harness.js' },
      },
    };
    // src 不在包里，只报真入口的缺（types / dist/harness.js），development 跳过
    assert.deepEqual(manifestGaps(manifest, dir), ['dist/index.d.ts', 'dist/harness.js']);
    writeFileSync(path.join(dir, 'dist', 'index.d.ts'), '');
    writeFileSync(path.join(dir, 'dist', 'harness.js'), '');
    assert.deepEqual(manifestGaps(manifest, dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('assertNoProviderInUmbrella 拒绝伞包夹带 Provider/typescript', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pack-provider-'));
  try {
    mkdirSync(path.join(dir, 'node_modules', '@weavecode'), { recursive: true });
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ dependencies: {}, bundleDependencies: [] }));
    assert.equal(assertNoProviderInUmbrella(dir), true);
    mkdirSync(path.join(dir, 'node_modules', 'typescript'), { recursive: true });
    assert.throws(() => assertNoProviderInUmbrella(dir), /typescript/);
    rmSync(path.join(dir, 'node_modules', 'typescript'), { recursive: true, force: true });
    mkdirSync(path.join(dir, 'node_modules', '@weavecode', 'weave-provider-typescript'), { recursive: true });
    assert.throws(() => assertNoProviderInUmbrella(dir), /weave-provider-typescript/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('主包 package.json 不声明或打包 Provider 与 typescript', () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const pkg = JSON.parse(readFileSync(path.join(repoRoot, 'packages', 'weave', 'package.json'), 'utf8'));
  const declared = [
    ...Object.keys(pkg.dependencies ?? {}),
    ...Object.keys(pkg.optionalDependencies ?? {}),
    ...Object.keys(pkg.peerDependencies ?? {}),
    ...(Array.isArray(pkg.bundleDependencies) ? pkg.bundleDependencies : []),
  ];
  const banned = declared.filter((name) => name === 'typescript' || name.startsWith('@weavecode/weave-provider-'));
  assert.deepEqual(banned, []);
});
