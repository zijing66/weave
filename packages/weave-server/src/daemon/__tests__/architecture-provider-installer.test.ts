import { afterEach, describe, expect, it } from 'vitest';
import './provider-fixture.js';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { installProvidersForLanguages, providerInstallMode } from '../architecture/providers/installer.js';

const dirs: string[] = [];
const savedNpm = process.env.WEAVE_NPM_BIN;
const savedWorkspace = process.env.WEAVE_ARCH_WORKSPACE_ROOT;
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
afterEach(() => {
  if (savedNpm === undefined) delete process.env.WEAVE_NPM_BIN;
  else process.env.WEAVE_NPM_BIN = savedNpm;
  if (savedWorkspace === undefined) delete process.env.WEAVE_ARCH_WORKSPACE_ROOT;
  else process.env.WEAVE_ARCH_WORKSPACE_ROOT = savedWorkspace;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

function fakeNpm(logFile: string): string {
  const script = mk('wai-fake-npm-');
  const file = path.join(script, 'npm.mjs');
  writeFileSync(
    file,
    [
      "import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';",
      "import path from 'node:path';",
      'const args = process.argv.slice(2);',
      'const cwd = process.cwd();',
      'let pkg = null;',
      'try { pkg = JSON.parse(readFileSync(path.join(cwd, "package.json"), "utf8")); } catch {}',
      "appendFileSync(process.env.FAKE_NPM_LOG, JSON.stringify({ args, cwd, pkg }) + '\\n');",
      'if (args[0] === "pack") {',
      '  const dest = args[args.indexOf("--pack-destination") + 1];',
      '  const name = pkg.name.replace(/^@/, "").replace("/", "-");',
      '  const file = `${name}-${pkg.version}.tgz`;',
      '  mkdirSync(dest, { recursive: true });',
      '  writeFileSync(path.join(dest, file), "tgz");',
      '  console.log(file);',
      '  process.exit(0);',
      '}',
      'process.exit(0);',
    ].join('\n'),
    'utf-8',
  );
  process.env.FAKE_NPM_LOG = logFile;
  return file;
}

function workspaceFixture(): string {
  const root = mk('wai-ws-');
  write(
    root,
    'packages/weave-provider-sdk/package.json',
    JSON.stringify({ name: '@weavecode/weave-provider-sdk', version: '0.1.0', files: ['dist'] }),
  );
  write(root, 'packages/weave-provider-sdk/dist/index.js', 'export {};\n');
  write(
    root,
    'packages/weave-provider-typescript/package.json',
    JSON.stringify({
      name: '@weavecode/weave-provider-typescript',
      version: '0.1.0',
      files: ['dist'],
      scripts: { prepack: 'pnpm build' },
      dependencies: { '@weavecode/weave-provider-sdk': 'workspace:^', typescript: '^5.6.0' },
    }),
  );
  write(root, 'packages/weave-provider-typescript/dist/provider.js', 'export {};\n');
  return root;
}

describe('provider installer', () => {
  it('packs local workspace closure and installs tarballs in workspace mode', async () => {
    const workspaceRoot = workspaceFixture();
    const prefix = mk('wai-prefix-');
    const logFile = path.join(mk('wai-log-'), 'log.jsonl');
    process.env.WEAVE_NPM_BIN = fakeNpm(logFile);
    const result = await installProvidersForLanguages(['typescript'], { prefix, workspaceRoot });
    expect(result).toMatchObject({
      mode: 'workspace',
      languages: ['typescript'],
      packages: ['@weavecode/weave-provider-typescript'],
      installed: ['@weavecode/weave-provider-sdk', '@weavecode/weave-provider-typescript'],
    });
    const log = readFileSync(logFile, 'utf-8').trim().split('\n').map((line) => JSON.parse(line) as { args: string[]; cwd: string; pkg: Record<string, unknown> });
    const packs = log.filter((entry) => entry.args[0] === 'pack');
    expect(packs).toHaveLength(2);
    const providerPack = packs.find((entry) => entry.pkg.name === '@weavecode/weave-provider-typescript');
    expect(providerPack?.pkg.scripts).toBeUndefined();
    expect((providerPack?.pkg.dependencies as Record<string, string>)['@weavecode/weave-provider-sdk']).toBe('0.1.0');
    const install = log.find((entry) => entry.args[0] === 'install');
    expect(install?.cwd).toBe(prefix);
    const manifest = JSON.parse(readFileSync(path.join(prefix, 'package.json'), 'utf-8')) as { dependencies: Record<string, string> };
    expect(manifest.dependencies['@weavecode/weave-provider-typescript']).toBe('0.1.0');
    expect(manifest.dependencies['@weavecode/weave-provider-sdk']).toBe('0.1.0');
  });

  it('installs registry packages directly in release mode', async () => {
    const prefix = mk('wai-prefix-');
    const logFile = path.join(mk('wai-log-'), 'log.jsonl');
    process.env.WEAVE_NPM_BIN = fakeNpm(logFile);
    delete process.env.WEAVE_ARCH_WORKSPACE_ROOT;
    expect(providerInstallMode(null)).toBe('registry');
    const result = await installProvidersForLanguages(['python'], { prefix, workspaceRoot: null });
    expect(result).toMatchObject({
      mode: 'registry',
      languages: ['python'],
      packages: ['@weavecode/weave-provider-tree-sitter-python'],
      installed: ['@weavecode/weave-provider-tree-sitter-python'],
    });
    const log = readFileSync(logFile, 'utf-8').trim().split('\n').map((line) => JSON.parse(line) as { args: string[]; cwd: string });
    expect(log).toHaveLength(1);
    expect(log[0]!.cwd).toBe(prefix);
    expect(log[0]!.args).toEqual(expect.arrayContaining(['install', '--prefix', prefix, '@weavecode/weave-provider-tree-sitter-python']));
  });

  it('rejects unsupported languages and missing local packages', async () => {
    await expect(installProvidersForLanguages(['json'], { prefix: mk('wai-prefix-') })).rejects.toMatchObject({ code: 'invalid-input' });
    await expect(installProvidersForLanguages(['typescript'], { prefix: mk('wai-prefix-'), workspaceRoot: mk('wai-empty-ws-') })).rejects.toMatchObject({
      code: 'provider-package-missing',
    });
  });
});
