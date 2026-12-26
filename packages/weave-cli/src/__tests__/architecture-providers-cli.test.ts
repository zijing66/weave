import { describe, it, expect, vi, afterEach } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  installProvider,
  installProviderTool,
  listProvidersJson,
  removeProviderTool,
  providersInstallDir,
  removeProvider,
  resolveNpmInvocation,
  updateProvider,
  verifyProvider,
  readOfflineLock,
  validateProviderName,
  validateProviderSpec,
  validateRegistry,
} from '../commands/architecture/install.js';
import { providersCommand, listProvidersCommand, installProviderCommand, removeProviderCommand, updateProviderCommand } from '../commands/architecture/providers.js';
import type { CommandContext } from '../parser.js';

const dirs: string[] = [];
function mk(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeFakeNpm(root: string): string {
  const script = path.join(root, 'fake-npm.cjs');
  writeFileSync(
    script,
    `
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (process.env.WEAVE_FAKE_NPM_LOG) {
  fs.appendFileSync(process.env.WEAVE_FAKE_NPM_LOG, JSON.stringify(args) + '\\n');
}
if (process.env.WEAVE_FAKE_NPM_FAIL) {
  console.error('fake npm failed');
  process.exit(Number(process.env.WEAVE_FAKE_NPM_FAIL));
}
const prefixIdx = args.indexOf('--prefix');
const prefix = prefixIdx >= 0 ? args[prefixIdx + 1] : process.cwd();
const cmd = args[0];
if (cmd === 'install') {
  const spec = args[args.length - 1];
  const name = spec.startsWith('@') ? spec.slice(0, spec.indexOf('@', 1)) : spec.split('@')[0];
  const ver = spec.includes('@') && !spec.startsWith('@') ? spec.slice(spec.indexOf('@') + 1) : '1.2.3';
  const dir = path.join(prefix, 'node_modules', ...name.split('/'));
  fs.mkdirSync(dir, { recursive: true });
  const bad = spec.includes('broken');
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
    name, version: ver === 'latest' ? '1.2.3' : ver, type: 'module',
    weave: { provider: {
      schemaVersion: 1, id: 'fake', protocolVersion: bad ? 1 : 2,
      engines: { weave: '>=0.1.0 <1.0.0' },
      languages: ['typescript'], extensions: ['.ts'], transport: 'wai-jsonrpc',
      analysisLevel: 'static-semantic',
      capabilities: { features: ['symbols'], incremental: false, workspaceIsolation: true },
      entry: './provider.js'
    } }
  }));
  fs.writeFileSync(path.join(dir, 'provider.js'), 'process.stdin.resume();\\n');
} else if (cmd === 'uninstall') {
  const name = args[args.length - 1];
  fs.rmSync(path.join(prefix, 'node_modules', ...name.split('/')), { recursive: true, force: true });
}
`,
    'utf-8',
  );
  return script;
}

describe('weave arch providers CLI', () => {
  it('registers list/install/remove/update/probe under arch providers and validates arguments', async () => {
    expect(providersCommand.subcommands?.map((s) => s.name)).toEqual(['list', 'install', 'install-tool', 'remove', 'remove-tool', 'update', 'probe', 'verify']);
    expect(updateProviderCommand.name).toBe('update');
    expect(validateProviderSpec('@weavecode/weave-provider-typescript@1.2.3')).toBeNull();
    expect(validateProviderSpec('../local.tgz')).toBe('tarball-not-found');
    expect(validateProviderSpec('--registry')).toBe('invalid-package-spec');
    expect(validateProviderSpec('pkg name')).toBe('invalid-package-spec');
    expect(validateProviderName('@scope/name')).toBeNull();
    expect(validateProviderName('name@1.0.0')).toBe('invalid-package-name');
    expect(validateRegistry('https://registry.npmjs.org/')).toBeNull();
    expect(validateRegistry('ftp://x')).toBe('invalid-registry');
    expect(validateRegistry('https://x y')).toBe('invalid-registry');

    const prev = process.exitCode;
    process.exitCode = 0;
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await installProviderCommand.action!({
        commandPath: ['arch', 'providers', 'install'],
        flags: {},
        positional: [],
        raw: [],
      } as CommandContext);
      expect(process.exitCode).toBe(1);
    } finally {
      err.mockRestore();
      process.exitCode = prev;
    }
  });

  it('installs a managed external tool from an explicit local archive via CLI', { timeout: 30_000 }, async () => {
    const prevData = process.env.WEAVE_DATA_DIR;
    const root = mk('weave-provider-cli-tool-');
    process.env.WEAVE_DATA_DIR = root;
    const prevLog = console.log;
    const logs: string[] = [];
    console.log = (line: unknown) => {
      logs.push(String(line));
    };
    try {
      const prefix = providersInstallDir();
      const pkgDir = path.join(prefix, 'node_modules', '@weavecode', 'weave-provider-managed-cli');
      mkdirSync(pkgDir, { recursive: true });
      const payload = Buffer.from('managed cli payload');
      const sha = createHash('sha256').update(payload).digest('hex');
      const platformKey = `${process.platform}-${process.arch}`;
      const tool = 'wai-cli-managed-tool';
      writeFileSync(
        path.join(pkgDir, 'package.json'),
        JSON.stringify({
          name: '@weavecode/weave-provider-managed-cli',
          version: '1.0.0',
          weave: {
            provider: {
              schemaVersion: 1,
              id: 'managed-cli-test',
              protocolVersion: 2,
              engines: { weave: '>=0.1.0', node: '>=22.5.0' },
              languages: ['go'],
              extensions: ['.go'],
              transport: 'lsp',
              analysisLevel: 'static-semantic',
              capabilities: { features: ['symbols'], incremental: false, workspaceIsolation: true },
              lsp: { command: tool, languageId: 'go' },
              requires: {
                externalBins: [
                  {
                    bin: tool,
                    managed: {
                      version: '0.1.0',
                      license: 'Apache-2.0',
                      archive: 'none',
                      platforms: { [platformKey]: { sha256: sha, archive: 'none', bin: tool } },
                    },
                  },
                ],
              },
              limits: { maxFileBytes: 1_048_576, maxFilesPerRequest: 200 },
            },
          },
        }),
      );
      const archive = path.join(root, 'payload.bin');
      writeFileSync(archive, payload);
      const code = await installProviderTool(tool, { archivePath: archive, json: true });
      expect(code).toBe(0);
      const result = JSON.parse(logs.join('\n')) as { bin: string; version: string; binPath: string };
      expect(result).toMatchObject({ bin: tool, version: '0.1.0' });
      expect(existsSync(result.binPath)).toBe(true);
      const listed = await listProvidersJson();
      expect(listed.providers.find((p) => p.id === 'managed-cli-test')?.status).toBe('available');

      const payloadNext = Buffer.from('managed cli payload v2');
      const archiveNext = path.join(root, 'payload-next.bin');
      writeFileSync(archiveNext, payloadNext);
      const pkgPath = path.join(pkgDir, 'package.json');
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8')) as {
        weave: {
          provider: {
            requires: {
              externalBins: Array<{
                managed: { version: string; platforms: Record<string, { sha256: string; sizeBytes?: number }> };
              }>;
            };
          };
        };
      };
      const nextManaged = pkg.weave.provider.requires.externalBins[0]!.managed;
      nextManaged.version = '0.2.0';
      nextManaged.platforms[platformKey]!.sha256 = createHash('sha256').update(payloadNext).digest('hex');
      nextManaged.platforms[platformKey]!.sizeBytes = payloadNext.length;
      writeFileSync(pkgPath, JSON.stringify(pkg));
      logs.length = 0;
      expect(await installProviderTool(tool, { archivePath: archiveNext, json: true })).toBe(0);
      const upgraded = JSON.parse(logs.join('\n')) as { bin: string; version: string; binPath: string };
      expect(upgraded).toMatchObject({ bin: tool, version: '0.2.0' });
      expect(existsSync(result.binPath)).toBe(false);
      expect(existsSync(upgraded.binPath)).toBe(true);

      logs.length = 0;
      expect(await removeProviderTool(tool, { json: true })).toBe(0);
      expect(JSON.parse(logs.join('\n'))).toMatchObject({ bin: tool, removed: true });
      expect(existsSync(upgraded.binPath)).toBe(false);
    } finally {
      console.log = prevLog;
      if (prevData === undefined) delete process.env.WEAVE_DATA_DIR;
      else process.env.WEAVE_DATA_DIR = prevData;
    }
  });

  it('dry-run prints a fixed npm prefix install command without executing', async () => {
    const prevData = process.env.WEAVE_DATA_DIR;
    process.env.WEAVE_DATA_DIR = mk('weave-provider-cli-dry-');
    const logs: string[] = [];
    const logSpy = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => logs.push(a.map(String).join(' ')));
    try {
      const code = await installProvider('@weavecode/weave-provider-fake@1.2.3', {
        registry: 'https://registry.example/',
        saveExact: true,
        dryRun: true,
      });
      expect(code).toBe(0);
      const line = logs.join('\n');
      expect(line).toContain('install --prefix');
      expect(line).toContain('--save-exact');
      expect(line).toContain('--registry https://registry.example/');
      expect(line).toContain('@weavecode/weave-provider-fake@1.2.3');
      expect(line).not.toContain('--dry-run');
      expect(existsSync(path.join(providersInstallDir(), 'node_modules'))).toBe(false);
    } finally {
      logSpy.mockRestore();
      if (prevData === undefined) delete process.env.WEAVE_DATA_DIR;
      else process.env.WEAVE_DATA_DIR = prevData;
    }
  });

  it('installs, lists, reports incompatible packages, removes, and passes through npm errors', async () => {
    const prevData = process.env.WEAVE_DATA_DIR;
    const prevNpm = process.env.WEAVE_NPM_BIN;
    const prevLog = process.env.WEAVE_FAKE_NPM_LOG;
    const prevFail = process.env.WEAVE_FAKE_NPM_FAIL;
    const dataDir = mk('weave-provider-cli-data-');
    const toolDir = mk('weave-provider-cli-tool-');
    process.env.WEAVE_DATA_DIR = dataDir;
    process.env.WEAVE_NPM_BIN = makeFakeNpm(toolDir);
    const logFile = path.join(toolDir, 'npm.log');
    process.env.WEAVE_FAKE_NPM_LOG = logFile;
    delete process.env.WEAVE_FAKE_NPM_FAIL;
    const logs: string[] = [];
    const errors: string[] = [];
    const logSpy = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => logs.push(a.map(String).join(' ')));
    const errSpy = vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => errors.push(a.map(String).join(' ')));
    try {
      const prefix = providersInstallDir();
      expect(prefix).toBe(path.join(dataDir, 'data', 'architecture', 'providers'));
      expect(resolveNpmInvocation(['install']).args[0]).toBe(process.env.WEAVE_NPM_BIN);

      const installCode = await installProvider('@weavecode/weave-provider-fake@1.2.3', {
        registry: 'https://registry.example/',
        saveExact: true,
      });
      expect(installCode).toBe(0);
      const installArgs = JSON.parse(readFileSync(logFile, 'utf-8').trim().split('\n')[0]) as string[];
      expect(installArgs).toEqual([
        'install',
        '--prefix',
        prefix,
        '--no-audit',
        '--no-fund',
        '--ignore-scripts',
        '--save-exact',
        '--registry',
        'https://registry.example/',
        '@weavecode/weave-provider-fake@1.2.3',
      ]);
      expect(existsSync(path.join(prefix, 'package.json'))).toBe(true);
      expect(existsSync(path.join(prefix, 'node_modules', '@weavecode', 'weave-provider-fake', 'package.json'))).toBe(true);

      const listed = await listProvidersJson();
      expect(listed.installDir).toBe(prefix);
      expect(listed.providers.some((p) => p.id === 'fake' && p.status === 'available')).toBe(true);
      expect(listed.coverage.some((c) => (c as { language: string }).language === 'typescript')).toBe(true);

      const broken = await installProvider('@weavecode/weave-provider-broken@1.0.0');
      expect(broken).toBe(1);
      expect(errors.join('\n')).toContain('已安装但不可用');

      const removeCode = await removeProvider('@weavecode/weave-provider-fake');
      expect(removeCode).toBe(0);
      const lines = readFileSync(logFile, 'utf-8').trim().split('\n');
      const uninstallArgs = JSON.parse(lines[lines.length - 1]!) as string[];
      expect(uninstallArgs).toEqual(['uninstall', '--prefix', prefix, '--no-audit', '--no-fund', '@weavecode/weave-provider-fake']);
      expect(existsSync(path.join(prefix, 'node_modules', '@weavecode', 'weave-provider-fake'))).toBe(false);

      process.env.WEAVE_FAKE_NPM_FAIL = '4';
      const failed = await installProvider('@weavecode/weave-provider-fake@1.2.3');
      expect(failed).toBe(4);

      logs.length = 0;
      const prevCode = process.exitCode;
      process.exitCode = 0;
      await listProvidersCommand.action!({
        commandPath: ['arch', 'providers', 'list'],
        flags: { json: true },
        positional: [],
        raw: [],
      } as CommandContext);
      const payload = JSON.parse(logs.join('\n')) as { coverage: Array<{ language: string; status: string }> };
      expect(payload.coverage.some((c) => c.language === 'typescript')).toBe(false);
      process.exitCode = prevCode;
    } finally {
      logSpy.mockRestore();
      errSpy.mockRestore();
      if (prevData === undefined) delete process.env.WEAVE_DATA_DIR;
      else process.env.WEAVE_DATA_DIR = prevData;
      if (prevNpm === undefined) delete process.env.WEAVE_NPM_BIN;
      else process.env.WEAVE_NPM_BIN = prevNpm;
      if (prevLog === undefined) delete process.env.WEAVE_FAKE_NPM_LOG;
      else process.env.WEAVE_FAKE_NPM_LOG = prevLog;
      if (prevFail === undefined) delete process.env.WEAVE_FAKE_NPM_FAIL;
      else process.env.WEAVE_FAKE_NPM_FAIL = prevFail;
    }
  });

  it('updates installed providers to latest and revalidates without rollback', async () => {
    const prevData = process.env.WEAVE_DATA_DIR;
    const prevNpm = process.env.WEAVE_NPM_BIN;
    const prevLog = process.env.WEAVE_FAKE_NPM_LOG;
    const prevFail = process.env.WEAVE_FAKE_NPM_FAIL;
    const dataDir = mk('weave-provider-cli-update-');
    const toolDir = mk('weave-provider-cli-update-tool-');
    process.env.WEAVE_DATA_DIR = dataDir;
    process.env.WEAVE_NPM_BIN = makeFakeNpm(toolDir);
    const logFile = path.join(toolDir, 'npm.log');
    process.env.WEAVE_FAKE_NPM_LOG = logFile;
    delete process.env.WEAVE_FAKE_NPM_FAIL;
    const logs: string[] = [];
    const errors: string[] = [];
    const logSpy = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => logs.push(a.map(String).join(' ')));
    const errSpy = vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => errors.push(a.map(String).join(' ')));
    try {
      const prefix = providersInstallDir();
      expect(await installProvider('@weavecode/weave-provider-fake@1.2.3')).toBe(0);
      const updated = await updateProvider();
      expect(updated).toBe(0);
      const lines = readFileSync(logFile, 'utf-8').trim().split('\n');
      expect(JSON.parse(lines[lines.length - 1]!)).toEqual([
        'install',
        '--prefix',
        prefix,
        '--no-audit',
        '--no-fund',
        '--ignore-scripts',
        '@weavecode/weave-provider-fake@1.2.3',
      ]);
      expect(logs.join('\n')).toContain('已更新 1 个 Provider 包');

      const broken = await updateProvider('@weavecode/weave-provider-broken@2.0.0');
      expect(broken).toBe(1);
      expect(errors.join('\n')).toContain('已安装但不可用');
      expect(existsSync(path.join(prefix, 'node_modules', '@weavecode', 'weave-provider-broken', 'package.json'))).toBe(true);
    } finally {
      logSpy.mockRestore();
      errSpy.mockRestore();
      if (prevData === undefined) delete process.env.WEAVE_DATA_DIR;
      else process.env.WEAVE_DATA_DIR = prevData;
      if (prevNpm === undefined) delete process.env.WEAVE_NPM_BIN;
      else process.env.WEAVE_NPM_BIN = prevNpm;
      if (prevLog === undefined) delete process.env.WEAVE_FAKE_NPM_LOG;
      else process.env.WEAVE_FAKE_NPM_LOG = prevLog;
      if (prevFail === undefined) delete process.env.WEAVE_FAKE_NPM_FAIL;
      else process.env.WEAVE_FAKE_NPM_FAIL = prevFail;
    }
  });
  it('verifies provider packages and validates offline lock checksums', async () => {
    const logs: string[] = [];
    const logSpy = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => logs.push(a.map(String).join(' ')));
    const toolDir = mk('weave-provider-offline-lock-');
    try {
      const pythonProvider = path.resolve('packages/weave-provider-tree-sitter-python');
      expect(await verifyProvider(pythonProvider, { json: true })).toBe(0);
      expect(logs.join('\n')).toContain('tree-sitter-python');
      const tgz = path.join(toolDir, 'fake.tgz');
      writeFileSync(tgz, 'fake');
      const lock = path.join(toolDir, 'lock.json');
      writeFileSync(lock, JSON.stringify({ tarballs: [{ path: 'fake.tgz', sha256: '0'.repeat(64), license: 'Apache-2.0' }] }));
      expect(readOfflineLock(lock).error).toBe('offline-checksum-mismatch');
      writeFileSync(lock, JSON.stringify({ tarballs: [{ path: 'fake.tgz', license: 'Proprietary' }] }));
      expect(readOfflineLock(lock).error).toBe('offline-license-not-allowed');
      writeFileSync(lock, JSON.stringify({ tarballs: [{ path: 'fake.tgz', license: 'Apache-2.0' }] }));
      expect(readOfflineLock(lock).tarballs).toEqual([tgz]);
    } finally {
      logSpy.mockRestore();
    }
  });

  it('validates offline lock v2 checksums and filters platform packages', () => {
    const toolDir = mk('weave-provider-offline-v2-');
    const file = path.join(toolDir, 'pkg.tgz');
    writeFileSync(file, 'fake-v2');
    const sha256 = createHash('sha256').update(readFileSync(file)).digest('hex');
    const lock = path.join(toolDir, 'lock.json');
    writeFileSync(lock, JSON.stringify({
      version: 2,
      tarballs: [{ name: '@weavecode/fake', version: '1.0.0', path: 'pkg.tgz', license: 'Apache-2.0' }],
    }));
    expect(readOfflineLock(lock).error).toBe('offline-lock-checksum-required');

    const otherPlatform = process.platform === 'win32' ? 'linux-x64' : 'win32-x64';
    writeFileSync(lock, JSON.stringify({
      version: 2,
      providers: ['@weavecode/fake'],
      tarballs: [
        { name: '@weavecode/fake', version: '1.0.0', path: 'pkg.tgz', sha256, license: 'Apache-2.0', kind: 'provider' },
        { name: '@weavecode/other', version: '1.0.0', path: 'pkg.tgz', sha256, license: 'Apache-2.0', platform: otherPlatform },
      ],
    }));
    const parsed = readOfflineLock(lock);
    expect(parsed.error).toBeUndefined();
    expect(parsed.version).toBe(2);
    expect(parsed.entries).toHaveLength(1);
    expect(parsed.entries[0]!.name).toBe('@weavecode/fake');
  });
});
