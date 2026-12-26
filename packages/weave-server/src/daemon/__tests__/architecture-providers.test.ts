import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import './provider-fixture.js';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isValidSemver, satisfiesRange } from '../architecture/providers/semver-range.js';
import { ContentLengthFramer, LineFramer, MAX_PROVIDER_MESSAGE_BYTES } from '../architecture/providers/batch-framing.js';
import { validateProviderPackage } from '../architecture/providers/manifest.js';
import { discoverProviders, projectProviderCoverage, resetDiscoveryCache } from '../architecture/providers/discovery.js';
import { resolveProviderRuntime, providerSetHashOf } from '../architecture/providers/runtime.js';
import { ProviderHost, buildProviderEnv, validateProviderFileResult } from '../architecture/providers/provider-host.js';
import { LspProviderHost } from '../architecture/providers/lsp-adapter.js';
import { buildArchitectureSnapshot } from '../architecture/index/pipeline.js';
import { openArchitectureDatabase } from '../architecture/persistence/database.js';
import { DEFAULT_ARCHITECTURE_SETTINGS } from '../settings/schema.js';
import { ArchitectureService } from '../architecture/service.js';
import { openDatabase } from '../../db/db.js';
import { ProjectRepository } from '../../repositories/projects.js';

const dirs: string[] = [];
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

let savedData: string | undefined;
beforeEach(() => {
  savedData = process.env.WEAVE_DATA_DIR;
  resetDiscoveryCache();
});
afterEach(() => {
  resetDiscoveryCache();
  if (savedData === undefined) delete process.env.WEAVE_DATA_DIR;
  else process.env.WEAVE_DATA_DIR = savedData;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

function validManifest(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    id: 'fake',
    protocolVersion: 2,
    engines: { weave: '>=0.1.0 <1.0.0', node: '>=20.0.0' },
    languages: ['typescript'],
    extensions: ['.ts'],
    transport: 'wai-jsonrpc',
    analysisLevel: 'static-semantic',
    capabilities: { features: ['symbols'], incremental: false, workspaceIsolation: true },
    entry: './provider.js',
    ...overrides,
  };
}

function makeProviderDir(root: string, manifestOverrides: Record<string, unknown> = {}, providerCode?: string): void {
  write(
    root,
    'package.json',
    JSON.stringify({
      name: '@weavecode/weave-provider-fake',
      version: '1.2.3',
      type: 'module',
      weave: { provider: validManifest(manifestOverrides) },
    }),
  );
  write(root, 'provider.js', providerCode ?? 'process.stdin.resume();\n');
}

const LSP_SERVER_SOURCE = `
const CRLF = String.fromCharCode(13, 10, 13, 10);
const respond = (msg) => {
  const body = Buffer.from(JSON.stringify(msg), 'utf8');
  process.stdout.write('Content-Length: ' + body.length + CRLF);
  process.stdout.write(body);
};
let rootUri = '';
let buf = Buffer.alloc(0);
process.stdin.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  for (;;) {
    const idx = buf.indexOf(CRLF);
    if (idx < 0) return;
    const header = buf.subarray(0, idx).toString('utf8');
    const m = header.match(/Content-Length: *([0-9]+)/i);
    if (!m) return;
    const len = Number(m[1]);
    if (buf.length < idx + 4 + len) return;
    const msg = JSON.parse(buf.subarray(idx + 4, idx + 4 + len).toString('utf8'));
    buf = buf.subarray(idx + 4 + len);
    if (msg.method === 'initialize') {
      rootUri = msg.params.rootUri;
      respond({ jsonrpc: '2.0', id: msg.id, result: { capabilities: { documentSymbolProvider: true, referencesProvider: true, definitionProvider: true, workspaceSymbolProvider: true } } });
    } else if (msg.method === 'textDocument/definition') {
      respond({ jsonrpc: '2.0', id: msg.id, result: [{ uri: rootUri + '/src/b.py', range: { start: { line: 0, character: 0 }, end: { line: 0, character: 7 } } }] });
    } else if (msg.method === 'workspace/symbol') {
      respond({ jsonrpc: '2.0', id: msg.id, result: [{ name: 'Greeter', kind: 5, location: { uri: rootUri + '/src/a.py', range: { start: { line: 0, character: 6 }, end: { line: 0, character: 13 } } } }] });
    } else if (msg.method === 'textDocument/documentSymbol') {
      respond({ jsonrpc: '2.0', id: msg.id, result: [
        { name: 'Greeter', kind: 5, range: { start: { line: 0, character: 0 }, end: { line: 2, character: 0 } }, selectionRange: { start: { line: 0, character: 6 }, end: { line: 0, character: 13 } }, children: [
          { name: '你好', kind: 12, range: { start: { line: 2, character: 0 }, end: { line: 3, character: 0 } }, selectionRange: { start: { line: 2, character: 4 }, end: { line: 2, character: 6 } } },
        ] },
      ] });
    } else if (msg.method === 'textDocument/references') {
      respond({ jsonrpc: '2.0', id: msg.id, result: [
        { uri: rootUri + '/src/b.py', range: { start: { line: 3, character: 2 }, end: { line: 3, character: 5 } } },
      ] });
    } else if (msg.method === 'shutdown') {
      respond({ jsonrpc: '2.0', id: msg.id, result: null });
    } else if (msg.method === 'exit') {
      process.exit(0);
    }
  }
});
`;

const CRASH_LSP_SERVER_SOURCE = `
const CRLF = String.fromCharCode(13, 10, 13, 10);
const respond = (msg) => {
  const body = Buffer.from(JSON.stringify(msg), 'utf8');
  process.stdout.write('Content-Length: ' + body.length + CRLF);
  process.stdout.write(body);
};
let buf = Buffer.alloc(0);
process.stdin.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  for (;;) {
    const idx = buf.indexOf(CRLF);
    if (idx < 0) return;
    const header = buf.subarray(0, idx).toString('utf8');
    const m = header.match(/Content-Length: *([0-9]+)/i);
    if (!m) return;
    const len = Number(m[1]);
    if (buf.length < idx + 4 + len) return;
    const msg = JSON.parse(buf.subarray(idx + 4, idx + 4 + len).toString('utf8'));
    buf = buf.subarray(idx + 4 + len);
    if (msg.method === 'initialize') respond({ jsonrpc: '2.0', id: msg.id, result: { capabilities: { documentSymbolProvider: true } } });
    else if (msg.method === 'textDocument/documentSymbol') process.exit(1);
    else if (msg.method === 'shutdown') respond({ jsonrpc: '2.0', id: msg.id, result: null });
    else if (msg.method === 'exit') process.exit(0);
  }
});
`;

function makeLspProviderDir(dir: string, serverSource = LSP_SERVER_SOURCE): void {
  write(
    dir,
    'package.json',
    JSON.stringify({
      name: '@weavecode/weave-provider-fake-lsp',
      version: '1.0.0',
      type: 'module',
      weave: {
        provider: validManifest({
          id: 'fake-lsp',
          languages: ['python'],
          extensions: ['.py'],
          transport: 'lsp',
          entry: undefined,
          capabilities: { features: ['symbols', 'references', 'diagnostics'], incremental: false, workspaceIsolation: true },
          lsp: { package: 'fake-lsp-dep', bin: 'fake-lsp-server', args: ['--stdio'], languageId: 'python' },
        }),
      },
    }),
  );
  write(
    dir,
    'node_modules/fake-lsp-dep/package.json',
    JSON.stringify({ name: 'fake-lsp-dep', version: '2.0.0', bin: { 'fake-lsp-server': 'server.js' } }),
  );
  write(dir, 'node_modules/fake-lsp-dep/server.js', serverSource);
}

describe('provider semver and framing', () => {
  it('parses semver and evaluates ranges', () => {
    expect(isValidSemver('1.2.3')).toBe(true);
    expect(isValidSemver('1.2')).toBe(false);
    expect(satisfiesRange('1.2.3', '>=1.0.0 <2.0.0')).toBe(true);
    expect(satisfiesRange('2.0.0', '>=1.0.0 <2.0.0')).toBe(false);
    expect(satisfiesRange('1.5.0', '^1.2.0')).toBe(true);
    expect(satisfiesRange('2.0.0', '^1.2.0')).toBe(false);
    expect(satisfiesRange('1.2.9', '~1.2.3')).toBe(true);
    expect(satisfiesRange('1.3.0', '~1.2.3')).toBe(false);
    expect(satisfiesRange('1.0.0', '1.0.0 || 2.0.0')).toBe(true);
    expect(satisfiesRange('3.0.0', '1.0.0 || 2.0.0')).toBe(false);
  });

  it('frames NDJSON with partial chunks and CRLF', () => {
    const lines: string[] = [];
    const errors: string[] = [];
    const framer = new LineFramer((line) => lines.push(line), (err) => errors.push(err.message));
    framer.push(Buffer.from('{"a":'));
    framer.push(Buffer.from('1}\r\n{"b":2}\n'));
    framer.end();
    expect(lines).toEqual(['{"a":1}', '{"b":2}']);
    expect(errors).toEqual([]);
  });

  it('rejects overlong NDJSON lines', () => {
    const errors: string[] = [];
    const framer = new LineFramer(() => undefined, (err) => errors.push(err.message), 16);
    framer.push(Buffer.from(`${'x'.repeat(20)}\n`));
    expect(errors.length).toBeGreaterThan(0);
    expect(MAX_PROVIDER_MESSAGE_BYTES).toBe(8 * 1024 * 1024);
  });

  it('frames Content-Length with split UTF-8 bytes', () => {
    const messages: unknown[] = [];
    const framer = new ContentLengthFramer((msg) => messages.push(msg), () => undefined);
    const payload = Buffer.from(JSON.stringify({ text: '架构' }), 'utf8');
    const frame = Buffer.concat([Buffer.from(`Content-Length: ${payload.length}\r\n\r\n`), payload]);
    framer.push(frame.subarray(0, 9));
    framer.push(frame.subarray(9));
    expect(messages).toEqual([{ text: '架构' }]);
  });
});

describe('provider manifest validation and discovery', () => {
  it('validates manifest fields, entry containment, and disabled state', async () => {
    const root = mk('wai-provider-');
    const pkg = path.join(root, 'pkg');
    makeProviderDir(pkg);
    const valid = await validateProviderPackage(pkg, { source: 'prefix' });
    expect(valid.provider?.manifest.id).toBe('fake');
    expect(valid.diagnostic.status).toBe('available');
    expect(valid.diagnostic.packageDisplayPath).not.toContain(root);

    const disabled = await validateProviderPackage(pkg, { source: 'prefix', disabledIds: ['fake'] });
    expect(disabled.diagnostic.status).toBe('disabled');

    const badProto = path.join(root, 'bad-proto');
    makeProviderDir(badProto, { protocolVersion: 3 });
    expect((await validateProviderPackage(badProto, { source: 'prefix' })).diagnostic.reasons.map((r) => r.code)).toContain(
      'protocol-version-mismatch',
    );

    const badEngine = path.join(root, 'bad-engine');
    makeProviderDir(badEngine, { engines: { weave: '>=9.0.0' } });
    expect((await validateProviderPackage(badEngine, { source: 'prefix' })).diagnostic.reasons.map((r) => r.code)).toContain(
      'engine-weave-mismatch',
    );

    const escape = path.join(root, 'escape');
    makeProviderDir(escape, { entry: '../outside.js' });
    expect((await validateProviderPackage(escape, { source: 'prefix' })).diagnostic.reasons.map((r) => r.code)).toContain(
      'entry-invalid',
    );

    const lsp = path.join(root, 'lsp');
    makeProviderDir(lsp, { transport: 'lsp', entry: undefined });
    expect((await validateProviderPackage(lsp, { source: 'prefix' })).diagnostic.reasons.map((r) => r.code)).toContain(
      'lsp-config-invalid',
    );
  });

  it('handles optional and required external bin diagnostics', async () => {
    const root = mk('wai-provider-bins-');
    const optionalPkg = path.join(root, 'optional');
    makeProviderDir(optionalPkg, {
      requires: { externalBins: [{ bin: 'wai-definitely-missing-tool-xyz', optional: true }] },
    });
    const optional = await validateProviderPackage(optionalPkg, { source: 'prefix' });
    expect(optional.diagnostic.status).toBe('degraded');
    expect(optional.diagnostic.reasons.map((r) => r.code)).toContain('external-bin-missing');
    expect(optional.provider).toBeDefined();

    const requiredPkg = path.join(root, 'required');
    makeProviderDir(requiredPkg, {
      requires: { externalBins: [{ bin: 'wai-definitely-missing-tool-xyz' }] },
    });
    const required = await validateProviderPackage(requiredPkg, { source: 'prefix' });
    expect(required.diagnostic.status).toBe('incompatible');
    expect(required.diagnostic.reasons.map((r) => r.code)).toContain('external-bin-missing');
    expect(required.provider).toBeUndefined();
  });

  it('validates and runs the copyable provider template through ProviderHost', async () => {
    const templateDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../weave-provider-template');

    const validated = await validateProviderPackage(templateDir, { source: 'settings-path' });
    expect(validated.diagnostic.status).toBe('available');
    expect(validated.provider?.manifest.id).toBe('example-basic');
    const root = mk('wai-template-run-');
    write(root, 'a.example', 'symbol alpha\nuse beta\n');
    const host = new ProviderHost(
      {
        manifest: validated.provider!.manifest,
        entryPath: validated.provider!.entryPath,
        packageVersion: validated.provider!.packageVersion,
      },
      { workspaceRoot: root },
    );
    try {
      await host.start();
      const detected = await host.detect();
      expect(detected).toMatchObject({ available: true, analysisLevel: 'syntax' });
      const hash = 'c'.repeat(64);
      await host.openWorkspace({
        workspaceSetHash: 'template-test',
        files: [{ path: 'a.example', contentHash: hash, sizeBytes: 20 }],
        reset: true,
      });
      const analyzed = await host.analyze({
        workspaceId: 'baseline',
        root,
        mode: 'syntax',
        files: [{ path: 'a.example', contentHash: hash, language: 'example', sizeBytes: 20 }],
      });
      const file = (analyzed.files as Array<Record<string, unknown>>)[0]!;
      expect(file).toMatchObject({ file: 'a.example', contentHash: hash, status: 'ok' });
      const symbols = file.symbols as Array<Record<string, unknown>>;
      expect(symbols.some((s) => s.name === 'alpha')).toBe(true);
      const edges = file.edges as Array<Record<string, unknown>>;
      expect(edges.some((e) => (e.to as { ref?: string })?.ref === 'beta')).toBe(true);
    } finally {
      await host.shutdown();
    }
  });

  it('resolves external-command LSP manifests without provider code', async () => {
    const root = mk('wai-lsp-command-');
    const dir = path.join(root, 'pkg');
    makeProviderDir(dir, {
      transport: 'lsp',
      entry: undefined,
      languages: ['go'],
      extensions: ['.go'],
      capabilities: { features: ['symbols', 'references', 'diagnostics'], incremental: true, workspaceIsolation: true },
      lsp: { command: process.execPath, args: ['--version'], languageId: 'go' },
    });
    const validated = await validateProviderPackage(dir, { source: 'settings-path' });
    expect(validated.diagnostic.status).toBe('available');
    expect(validated.provider?.lspLaunch).toMatchObject({
      command: process.execPath,
      args: ['--version'],
      packageName: `external:${process.execPath}`,
      languageId: 'go',
    });
    const missing = path.join(root, 'missing-command');
    makeProviderDir(missing, {
      transport: 'lsp',
      entry: undefined,
      languages: ['go'],
      extensions: ['.go'],
      capabilities: { features: ['symbols'], incremental: true, workspaceIsolation: true },
      lsp: { command: 'wai-definitely-missing-lsp-xyz', languageId: 'go' },
    });
    expect((await validateProviderPackage(missing, { source: 'settings-path' })).diagnostic.reasons.map((r) => r.code)).toContain(
      'external-bin-missing',
    );
  });

  it('validates LSP manifests, resolves installed dependency bins, and analyzes through ProviderRuntime', async () => {
    const root = mk('wai-lsp-provider-');
    const providerDir = path.join(root, 'pkg');
    makeLspProviderDir(providerDir);
    const validated = await validateProviderPackage(providerDir, { source: 'settings-path' });
    expect(validated.diagnostic.status).toBe('available');
    expect(validated.provider?.manifest.transport).toBe('lsp');
    expect(validated.provider?.lspLaunch?.command).toBe(process.execPath);
    expect(validated.provider?.lspLaunch?.args[0]).toContain('server.js');

    const missing = path.join(root, 'missing-dep');
    makeProviderDir(missing, {
      transport: 'lsp',
      entry: undefined,
      lsp: { package: 'not-installed-lsp-dep', bin: 'server', languageId: 'python' },
    });
    expect((await validateProviderPackage(missing, { source: 'settings-path' })).diagnostic.reasons.map((r) => r.code)).toContain(
      'dependencies-unresolved',
    );

    const project = mk('wai-lsp-project-');
    write(project, 'src/a.py', 'class Greeter:\n\n\ndef hello():\n    return 1\n');
    write(project, 'src/b.py', 'from a import Greeter\n\nGreeter()\n');
    const host = new LspProviderHost(
      {
        manifest: validated.provider!.manifest,
        lspLaunch: validated.provider!.lspLaunch!,
        packageVersion: validated.provider!.packageVersion,
      },
      { workspaceRoot: project },
    );
    try {
      await host.start();
      const defs = (await host.definition('src/a.py', 0, 6)) as Array<{ uri: string }>;
      expect(defs[0]?.uri).toContain('/src/b.py');
      const workspaceSymbols = (await host.workspaceSymbols('Greeter')) as Array<{ name: string }>;
      expect(workspaceSymbols[0]?.name).toBe('Greeter');
      await host.didChange('src/a.py', 'class Greeter:\n    pass\n');
    } finally {
      await host.shutdown();
    }
    const runtime = await resolveProviderRuntime(
      project,
      'baseline',
      { extraPaths: [providerDir], extraPackages: [], disabled: [] },
      { force: true },
    );
    try {
      const provider = runtime.activeProviderForLanguage('python', '.py');
      expect(provider?.manifest.id).toBe('fake-lsp');
      const hashA = 'a'.repeat(64);
      const hashB = 'b'.repeat(64);
      const result = await runtime.analyze(
        provider!,
        [{ file: 'src/a.py', contentHash: hashA, language: 'python', sizeBytes: 50 }],
        [
          { path: 'src/a.py', blobHash: hashA, sizeBytes: 50 },
          { path: 'src/b.py', blobHash: hashB, sizeBytes: 35 },
        ],
      );
      const file = result.results.get('src/a.py');
      expect(file?.symbols.some((s) => s.name === 'Greeter' && s.kind === 'class' && s.identityQuality === 'lsp-symbol')).toBe(true);
      expect(file?.symbols.some((s) => s.name === '你好' && s.qualifiedName === 'Greeter.你好')).toBe(true);
      expect(
        file?.edges.some(
          (e) =>
            e.relation === 'references' &&
            e.to.file === 'src/b.py' &&
            e.resolutionStatus === 'partially-resolved' &&
            e.origin === 'lsp',
        ),
      ).toBe(true);
    } finally {
      await runtime.close();
    }

    const crashDir = path.join(root, 'crash-pkg');
    makeLspProviderDir(crashDir, CRASH_LSP_SERVER_SOURCE);
    const crashRuntime = await resolveProviderRuntime(
      project,
      'baseline',
      { extraPaths: [crashDir], extraPackages: [], disabled: [] },
      { force: true },
    );
    try {
      const crashing = crashRuntime.activeProviderForLanguage('python', '.py');
      expect(crashing?.manifest.id).toBe('fake-lsp');
      const failed = await crashRuntime.analyze(
        crashing!,
        [{ file: 'src/a.py', contentHash: 'a'.repeat(64), language: 'python', sizeBytes: 50 }],
        [{ path: 'src/a.py', blobHash: 'a'.repeat(64), sizeBytes: 50 }],
      );
      expect(failed.errors.get('src/a.py')).toMatch(/lsp-exited|lsp-spawn-failed/);
      expect(crashing?.diagnostic.status).toBe('error');
    } finally {
      await crashRuntime.close();
    }
  });

  it('discovers prefix over settings path, records shadowing, and reports coverage', async () => {
    const dataDir = mk('wai-provider-data-');
    process.env.WEAVE_DATA_DIR = dataDir;
    const prefixPkg = path.join(dataDir, 'data', 'architecture', 'providers', 'node_modules', '@weavecode', 'weave-provider-fake');
    makeProviderDir(prefixPkg);
    const extraRoot = mk('wai-provider-extra-');
    makeProviderDir(path.join(extraRoot, 'fake-other'));
    const result = await discoverProviders(
      { extraPaths: [path.join(extraRoot, 'fake-other')], extraPackages: [], disabled: [] },
      { force: true },
    );
    const fake = result.providers.find((p) => p.id === 'fake');
    expect(fake?.source).toBe('prefix');
    expect(fake?.shadowed?.length).toBeGreaterThan(0);
    expect(result.coverage.find((c) => c.language === 'typescript')?.status).toBe('available');
    expect(result.coverage.find((c) => c.language === 'javascript')).toBeUndefined();
    const projectCoverage = projectProviderCoverage(result.coverage, ['c', 'python', 'typescript', 'markdown', 'json']);
    expect(projectCoverage.map((c) => c.language).sort()).toEqual(['c', 'markdown', 'python', 'typescript']);
    expect(projectCoverage.find((c) => c.language === 'markdown')).toMatchObject({
      status: 'available',
      providerId: 'builtin-document',
    });
    expect(result.providers.find((p) => p.id === 'builtin-document')).toMatchObject({
      source: 'builtin',
      status: 'available',
      languages: ['markdown'],
    });
    expect(projectCoverage.find((c) => c.language === 'typescript')?.status).toBe('available');
    expect(projectCoverage.find((c) => c.language === 'c')).toMatchObject({
      status: 'missing',
      reason: 'provider-missing',
      installCommand: 'weave arch providers install @weavecode/weave-provider-tree-sitter-c',
    });
    expect(providerSetHashOf(result.validated)).not.toBe(providerSetHashOf([]));
  });
});

describe('provider host protocol and isolation', () => {
  const fakeProvider = `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
const cancelled = new Set();
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === '$/cancelRequest') { cancelled.add(msg.params.id); return; }
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 2, provider: { id: 'fake', version: '1.2.3' } } });
  } else if (msg.method === 'workspace/open') {
    send({ jsonrpc: '2.0', id: msg.id, result: { workspaceId: 'baseline', files: (msg.params.files ?? []).length } });
  } else if (msg.method === 'detect') {
    send({ jsonrpc: '2.0', id: msg.id, result: { available: true, analysisLevel: 'static-semantic', reasons: [] } });
  } else if (msg.method === 'analyze') {
    if (msg.params.files[0].path === 'crash.ts') { process.exit(3); }
    if (msg.params.files[0].path === 'hang.ts') { return; }
    if (msg.params.files[0].path === 'big.ts') { process.stdout.write('x'.repeat(9 * 1024 * 1024) + '\\n'); return; }
    if (msg.params.files[0].path === 'cancel.ts') {
      setTimeout(() => {
        if (cancelled.has(msg.id)) send({ jsonrpc: '2.0', id: msg.id, error: { code: -32800, message: 'cancelled' } });
      }, 20);
      return;
    }
    const f = msg.params.files[0];
    if (f.path === 'env.ts') {
      send({ jsonrpc: '2.0', id: msg.id, result: { files: [{ file: f.path, contentHash: f.contentHash, status: 'ok', symbols: [], edges: [], env: { secret: process.env.SECRET_TOKEN ?? null, provider: process.env.WEAVE_PROVIDER ?? null } }] } });
      return;
    }
    send({ jsonrpc: '2.0', id: msg.id, result: { files: [{ file: f.path, contentHash: f.contentHash, status: 'ok', symbols: [{ key: 'fake1', kind: 'function', name: 'f', span: { startLine: 1, startColumn: 0, endLine: 1, endColumn: 1 } }], edges: [] }] } });
  } else if (msg.method === 'shutdown') {
    send({ jsonrpc: '2.0', id: msg.id, result: null });
  } else if (msg.method === 'exit') {
    process.exit(0);
  }
});
`;
  let host: ProviderHost | null = null;
  afterEach(async () => {
    if (host) await host.shutdown().catch(() => undefined);
    host = null;
  });

  it('initializes, analyzes, validates results, times out, cancels, and isolates crashes', async () => {
    const root = mk('wai-provider-host-');
    const pkg = path.join(root, 'pkg');
    makeProviderDir(pkg, {}, fakeProvider);
    writeFileSync(path.join(root, 'a.ts'), 'export function f() {}\n');
    const validated = (await validateProviderPackage(pkg, { source: 'prefix' })).provider!;
    process.env.SECRET_TOKEN = 'top-secret';
    try {
      host = new ProviderHost(
        { manifest: validated.manifest, entryPath: validated.entryPath, packageVersion: validated.packageVersion },
        { workspaceRoot: root, workspaceId: 'baseline', analyzeTimeoutMs: 300 },
      );
      const init = (await host.start()) as { protocolVersion: number };
      expect(init.protocolVersion).toBe(2);
      expect((await host.detect()).analysisLevel).toBe('static-semantic');
      await host.openWorkspace({ workspaceSetHash: 's', files: [{ path: 'a.ts', contentHash: 'h1' }], reset: true });
      const result = await host.analyze({
        workspaceId: 'baseline',
        root,
        mode: 'semantic',
        files: [{ path: 'a.ts', contentHash: 'h1' }],
        workspaceFiles: [{ path: 'a.ts', contentHash: 'h1' }],
        workspaceSetHash: 's',
      });
      expect(Array.isArray(result.files)).toBe(true);
      const envResult = await host.analyze({
        workspaceId: 'baseline',
        root,
        mode: 'semantic',
        files: [{ path: 'env.ts', contentHash: 'h2' }],
        workspaceFiles: [{ path: 'env.ts', contentHash: 'h2' }],
        workspaceSetHash: 's',
      });
      const envFile = (envResult.files as Array<{ env?: { secret: string | null; provider: string | null } }>)[0];
      expect(envFile?.env).toEqual({ secret: null, provider: '1' });

      await expect(
        host.analyze(
          {
            workspaceId: 'baseline',
            root,
            mode: 'semantic',
            files: [{ path: 'hang.ts', contentHash: 'h3' }],
            workspaceFiles: [{ path: 'hang.ts', contentHash: 'h3' }],
            workspaceSetHash: 's',
          },
          { timeoutMs: 50 },
        ),
      ).rejects.toThrow(/provider-timeout/);

      const ac = new AbortController();
      const cancelled = host.analyze(
        {
          workspaceId: 'baseline',
          root,
          mode: 'semantic',
          files: [{ path: 'cancel.ts', contentHash: 'h4' }],
          workspaceFiles: [{ path: 'cancel.ts', contentHash: 'h4' }],
          workspaceSetHash: 's',
        },
        { signal: ac.signal },
      );
      setTimeout(() => ac.abort(), 5);
      await expect(cancelled).rejects.toThrow(/request-cancelled/);
      await expect(
        host.analyze(
          {
            workspaceId: 'baseline',
            root,
            mode: 'semantic',
            files: [{ path: 'big.ts', contentHash: 'h6' }],
            workspaceFiles: [{ path: 'big.ts', contentHash: 'h6' }],
            workspaceSetHash: 's',
          },
          { timeoutMs: 5_000 },
        ),
      ).rejects.toThrow(/provider-protocol-error|provider-message-too-large|provider-output-too-large/);
      await expect(
        host.analyze({
          workspaceId: 'baseline',
          root,
          mode: 'semantic',
          files: [{ path: 'crash.ts', contentHash: 'h5' }],
          workspaceFiles: [{ path: 'crash.ts', contentHash: 'h5' }],
          workspaceSetHash: 's',
        }),
      ).rejects.toThrow(/provider-crashed/);
    } finally {
      delete process.env.SECRET_TOKEN;
    }

    expect(buildProviderEnv('baseline').SECRET_TOKEN).toBeUndefined();
    const bad = validateProviderFileResult({ file: 'b.ts', contentHash: 'y', status: 'ok', symbols: [], edges: [] }, 'b.ts', 'y');
    expect(() => validateProviderFileResult({ file: 'b.ts', contentHash: 'wrong', status: 'ok', symbols: [], edges: [] }, 'b.ts', 'y')).toThrow();
    expect(bad.file).toBe('b.ts');
  });
});

describe('TypeScript provider end-to-end', () => {
  it('indexes a tsconfig project with static-semantic symbols and cross-file edges', async () => {
    const dataDir = mk('wai-ts-provider-data-');
    process.env.WEAVE_DATA_DIR = dataDir;
    const project = mk('wai-ts-provider-project-');
    write(project, 'tsconfig.json', JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'ESNext', strict: true }, include: ['src'] }));
    write(project, 'src/types.ts', 'export interface Greeter {\n  greet(name: string): string;\n}\n');
    write(project, 'src/a.ts', "import type { Greeter } from './types';\nexport class A implements Greeter {\n  greet(name: string) { return name; }\n}\n");
    write(project, 'src/b.ts', "import { A } from './a';\nexport function make() { return new A(); }\nexport const value = make();\n");
    const providerRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../weave-provider-typescript');
    const opened = openArchitectureDatabase(path.join(mk('wai-ts-provider-cache-'), 'architecture.sqlite'));
    try {
      const result = await buildArchitectureSnapshot(opened.db, {
        projectId: 1,
        projectRoot: project,
        settings: {
          ...DEFAULT_ARCHITECTURE_SETTINGS,
          providers: { extraPaths: [providerRoot], extraPackages: [], disabled: [] },
        },
        mode: 'full',
      });
      expect(result.status).toBe('ready');
      expect(result.degradedReasons).toEqual([]);
      expect(result.stats.symbols).toBeGreaterThan(3);
      const symbols = opened.db
        .prepare('SELECT name, kind, analysis_level FROM symbols WHERE snapshot_id = ? ORDER BY name')
        .all(result.snapshotId) as Array<{ name: string; kind: string; analysis_level: string }>;
      expect(symbols.some((s) => s.name === 'A' && s.kind === 'class' && s.analysis_level === 'static-semantic')).toBe(true);
      expect(symbols.some((s) => s.name === 'Greeter' && s.kind === 'interface')).toBe(true);
      const edges = opened.db
        .prepare('SELECT relation, resolution_status FROM edges WHERE snapshot_id = ?')
        .all(result.snapshotId) as Array<{ relation: string; resolution_status: string }>;
      expect(edges.some((e) => e.relation === 'implements' && e.resolution_status === 'resolved')).toBe(true);
      expect(edges.some((e) => e.relation === 'imports' && e.resolution_status === 'resolved')).toBe(true);
      expect(edges.some((e) => e.relation === 'calls' && e.resolution_status === 'resolved')).toBe(true);
      expect(edges.some((e) => e.relation === 'instantiates' && e.resolution_status === 'resolved')).toBe(true);
      const evidence = opened.db
        .prepare("SELECT provider_id, analysis_level, source FROM evidence WHERE snapshot_id = ? LIMIT 1")
        .get(result.snapshotId) as { provider_id: string; analysis_level: string; source: string };
      expect(evidence.provider_id).toBe('typescript');
      expect(evidence.analysis_level).toBe('static-semantic');
      expect(evidence.source).toBe('compiler');
    } finally {
      opened.close();
    }
  });

  it('marks the snapshot stale when the provider set changes and clears it after reindex', async () => {
    const dataDir = mk('wai-provider-stale-data-');
    process.env.WEAVE_DATA_DIR = dataDir;
    const project = mk('wai-provider-stale-project-');
    write(project, 'src/a.ts', 'export function alpha() { return 1; }\n');
    const providerRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../weave-provider-typescript');
    const dummyRoot = mk('wai-provider-stale-dummy-');
    makeProviderDir(dummyRoot, {
      id: 'dummy-python',
      languages: ['python'],
      extensions: ['.py'],
      analysisLevel: 'syntax',
      role: 'syntax',
    });
    let settings = {
      ...DEFAULT_ARCHITECTURE_SETTINGS,
      providers: { extraPaths: [dummyRoot], extraPackages: [], disabled: [] },
    };
    const service = new ArchitectureService({
      projects: {
        getById: (id: number) => (id === 1 ? { id: 1, path: project, archivedAt: null } : undefined),
        list: () => [],
      } as never,
      getSettings: () => settings,
    });
    try {
      const first = await service.indexAndWait(1, 'full');
      expect(first.degradedReasons).toContain('semantic-provider-missing');
      const status1 = (await service.queries.status(1, { lazy: false })) as { index: { stale: boolean } };
      expect(status1.index.stale).toBe(false);
      const snapshotsBefore = (await service.queries.listSnapshots(1, '10')) as {
        snapshots: Array<{ snapshotId: string; providerSetHash?: string }>;
      };
      settings = {
        ...settings,
        providers: { extraPaths: [providerRoot], extraPackages: [], disabled: [] },
      };
      const status2 = (await service.queries.status(1, { lazy: false })) as {
        index: { stale: boolean };
        providerCoverage: Array<{ language: string; status: string; providerId?: string }>;
      };
      expect(status2.index.stale).toBe(true);
      expect(status2.providerCoverage.find((c) => c.language === 'typescript')).toMatchObject({
        status: 'available',
        providerId: 'typescript',
      });
      const second = await service.indexAndWait(1, 'full');
      expect(second.snapshotId).not.toBe(first.snapshotId);
      const status3 = (await service.queries.status(1, { lazy: false })) as { index: { stale: boolean } };
      expect(status3.index.stale).toBe(false);
      const snapshotsAfter = (await service.queries.listSnapshots(1, '10')) as {
        snapshots: Array<{ snapshotId: string }>;
      };
      expect(snapshotsAfter.snapshots.length).toBeGreaterThanOrEqual(2);
      expect(snapshotsBefore.snapshots.some((s) => s.snapshotId === first.snapshotId)).toBe(true);
    } finally {
      service.close();
    }
  });

  it('hot-reloads provider code with devWatch and probes one file without full index', { timeout: 20_000 }, async () => {
    const dataDir = mk('wai-provider-watch-data-');
    process.env.WEAVE_DATA_DIR = dataDir;
    const project = mk('wai-provider-watch-project-');
    write(project, 'package.json', JSON.stringify({ name: 'watch-fixture', version: '1.0.0' }));
    write(project, 'src/a.ts', 'export const value = 1;\n');
    const providerCode = (version: string) =>
      [
        "import readline from 'node:readline';",
        'const rl = readline.createInterface({ input: process.stdin });',
        "const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');",
        `const VERSION = '${version}';`,
        "rl.on('line', (line) => {",
        '  const msg = JSON.parse(line);',
        "  if (msg.method === 'initialize') send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 2 } });",
        "  else if (msg.method === 'workspace/open') send({ jsonrpc: '2.0', id: msg.id, result: { workspaceId: 'baseline', files: (msg.params.files ?? []).length } });",
        "  else if (msg.method === 'detect') send({ jsonrpc: '2.0', id: msg.id, result: { available: true, analysisLevel: 'static-semantic', reasons: [] } });",
        "  else if (msg.method === 'analyze') {",
        '    const files = (msg.params.files ?? []).map((f) => ({',
        '      file: f.path, contentHash: f.contentHash, status: \'ok\',',
        '      symbols: [{ key: `fake-${VERSION}`, kind: \'function\', name: `fn_${VERSION}`, span: { startLine: 1, startColumn: 0, endLine: 1, endColumn: 1 } }],',
        '      edges: [],',
        '    }));',
        "    send({ jsonrpc: '2.0', id: msg.id, result: { files } });",
        "  } else if (msg.method === 'shutdown') send({ jsonrpc: '2.0', id: msg.id, result: null });",
        "  else if (msg.method === 'exit') process.exit(0);",
        '});',
      ].join('\n');
    const provider = mk('wai-provider-watch-pkg-');
    makeProviderDir(provider, {}, providerCode('v1'));
    const mainDb = openDatabase(':memory:');
    const projects = new ProjectRepository(mainDb);
    const projectId = projects.register({ path: project, name: 'watch', token: 'tok', source: 'init' }).id;
    const settings = {
      ...DEFAULT_ARCHITECTURE_SETTINGS,
      providers: { extraPaths: [provider], extraPackages: [], disabled: [], devWatch: true },
    };
    const service = new ArchitectureService({ projects, getSettings: () => settings });
    try {
      const first = await service.indexAndWait(projectId, 'full');
      expect(first.status).toBe('ready');
      const probe1 = await service.workspaceOps.probeProvider(projectId, ['src/a.ts']);
      const result1 = (probe1.results as Array<Record<string, unknown>>)[0]!;
      const symbols1 = (result1.result as { symbols: Array<{ name: string }> }).symbols;
      expect(symbols1.some((s) => s.name === 'fn_v1')).toBe(true);
      const fingerprint1 = result1.providerFingerprint;
      writeFileSync(path.join(provider, 'provider.js'), providerCode('v2'), 'utf-8');
      let activeId = first.snapshotId;
      for (let i = 0; i < 120 && activeId === first.snapshotId; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        const status = (await service.queries.status(projectId, { lazy: false })) as { index: Record<string, unknown> };
        const id = typeof status.index.activeSnapshotId === 'string' ? status.index.activeSnapshotId : '';
        if (id && id !== first.snapshotId) activeId = id;
      }
      expect(activeId).not.toBe(first.snapshotId);
      const probe2 = await service.workspaceOps.probeProvider(projectId, ['src/a.ts']);
      const result2 = (probe2.results as Array<Record<string, unknown>>)[0]!;
      expect((result2.result as { symbols: Array<{ name: string }> }).symbols.some((s) => s.name === 'fn_v2')).toBe(true);
      expect(result2.providerFingerprint).not.toBe(fingerprint1);
    } finally {
      service.close();
      mainDb.close();
    }
  });

  it('records provider failure and leaves files unparsed when a provider process fails', { timeout: 20_000 }, async () => {
    const dataDir = mk('wai-provider-fallback-data-');
    process.env.WEAVE_DATA_DIR = dataDir;
    const project = mk('wai-provider-fallback-project-');
    write(project, 'src/a.ts', 'export function alpha() { return 1; }\n');
    write(project, 'src/b.ts', "import { alpha } from './a';\nexport const beta = alpha();\n");
    const provider = mk('wai-provider-fallback-pkg-');
    makeProviderDir(provider, {}, 'process.exit(2);\n');
    const opened = openArchitectureDatabase(path.join(mk('wai-provider-fallback-cache-'), 'architecture.sqlite'));
    try {
      const result = await buildArchitectureSnapshot(opened.db, {
        projectId: 1,
        projectRoot: project,
        settings: {
          ...DEFAULT_ARCHITECTURE_SETTINGS,
          providers: { extraPaths: [provider], extraPackages: [], disabled: [] },
        },
        mode: 'full',
      });
      expect(result.degradedReasons).toContain('provider-failed:fake');
      const ev = opened.db
        .prepare('SELECT DISTINCT provider_id FROM evidence WHERE snapshot_id = ?')
        .all(result.snapshotId) as Array<{ provider_id: string }>;
      expect(ev.map((e) => e.provider_id)).not.toContain('builtin-basic');
      expect(result.stats.filesParsed).toBe(0);
    } finally {
      opened.close();
    }
  });
});
