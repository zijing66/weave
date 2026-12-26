import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import {
  installManagedTool,
  managedToolPlatformKey,
  readManagedToolLedger,
  resolveManagedToolBin,
  uninstallManagedTool,
  validateManagedDeclaration,
} from '../architecture/providers/managed-tools.js';
import { missingBuildMetadata, validateProviderPackage } from '../architecture/providers/manifest.js';

function sha256(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

function tarHeader(name: string, size: number, type = '0'): Buffer {
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, 'utf8');
  header.write('0000644\0', 100, 8, 'ascii');
  header.write('0000000\0', 108, 8, 'ascii');
  header.write('0000000\0', 116, 8, 'ascii');
  header.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
  header.write('00000000000\0', 136, 12, 'ascii');
  header.write('        ', 148, 8, 'ascii');
  header[156] = type.charCodeAt(0);
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return header;
}

function tgz(entries: Record<string, string | Buffer>): Buffer {
  const chunks: Buffer[] = [];
  for (const [name, content] of Object.entries(entries)) {
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf-8');
    const pad = (512 - (data.length % 512)) % 512;
    chunks.push(tarHeader(name, data.length), data, Buffer.alloc(pad));
  }
  chunks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(chunks));
}

function managedFor(archive: Buffer, extra: Record<string, unknown> = {}) {
  const platformKey = managedToolPlatformKey();
  return {
    version: '0.1.0',
    license: 'Apache-2.0',
    notice: 'THIRD_PARTY_NOTICES.md',
    bin: 'bin/gopls',
    archive: 'tar.gz' as const,
    platforms: {
      [platformKey]: {
        url: 'https://example.invalid/gopls.tar.gz',
        sha256: sha256(archive),
        sizeBytes: archive.length,
        ...extra,
      },
    },
  };
}

function writeProviderDir(dir: string, manifest: Record<string, unknown>): void {
  mkdirSync(dir, { recursive: true });
  const base = {
    schemaVersion: 1,
    id: 'managed-test',
    protocolVersion: 2,
    engines: { weave: '>=0.1.0', node: '>=22.5.0' },
    languages: ['go'],
    extensions: ['.go'],
    transport: 'lsp',
    analysisLevel: 'static-semantic',
    capabilities: { features: ['symbols', 'references'], incremental: false, workspaceIsolation: true, workspaceIndex: true },
    limits: { maxFileBytes: 1_048_576, maxFilesPerRequest: 200 },
    ...manifest,
  };
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: '@weavecode/weave-provider-managed-test', version: '1.0.0', weave: { provider: base } }));
}

describe('managed external tools', () => {
  let tempRoot: string;
  let dataDir: string;
  let savedDataDir: string | undefined;

  beforeEach(() => {
    savedDataDir = process.env.WEAVE_DATA_DIR;
    tempRoot = mkdtempSync(path.join(tmpdir(), 'wai-managed-tools-'));
    dataDir = path.join(tempRoot, 'data');
    process.env.WEAVE_DATA_DIR = path.join(tempRoot, 'env');
  });

  afterEach(() => {
    if (savedDataDir === undefined) delete process.env.WEAVE_DATA_DIR;
    else process.env.WEAVE_DATA_DIR = savedDataDir;
    rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5 });
  });

  it('validates managed tool declarations and rejects unsafe fields', () => {
    const archive = tgz({ 'bin/gopls': 'echo gopls\n' });
    expect(validateManagedDeclaration('gopls', managedFor(archive))).toEqual([]);
    const bad = managedFor(archive, { url: 'http://example.invalid/gopls.zip', sha256: 'bad', bin: '../escape' });
    const codes = validateManagedDeclaration('gopls', { ...managedFor(archive), platforms: { [managedToolPlatformKey()]: bad.platforms[managedToolPlatformKey()] } });
    expect(codes.map((reason) => reason.code)).toContain('requires-invalid');
    expect(codes.some((reason) => reason.message.includes('https'))).toBe(true);
    expect(codes.some((reason) => reason.message.includes('sha256'))).toBe(true);
  });

  it('installs, resolves, rolls back failed upgrades, and uninstalls a managed archive', { timeout: 60_000 }, async () => {
    const archive = tgz({ 'bin/gopls': '#!/bin/sh\necho gopls\n', LICENSE: 'Apache-2.0' });
    const managed = managedFor(archive);
    const archivePath = path.join(tempRoot, 'gopls.tar.gz');
    writeFileSync(archivePath, archive);

    const installed = await installManagedTool({ bin: 'gopls', managed, archivePath, dataDir });
    expect(installed.sha256).toBe(sha256(archive));
    expect(installed.binPath).toBe(resolveManagedToolBin('gopls', { version: '0.1.0', dataDir }));
    expect(readFileSync(installed.binPath, 'utf-8')).toContain('gopls');
    expect(readManagedToolLedger(dataDir).tools.gopls?.[managedToolPlatformKey()]?.version).toBe('0.1.0');

    const traversal = tgz({ '../evil.txt': 'owned', 'bin/gopls': 'bad' });
    const traversalPath = path.join(tempRoot, 'traversal.tar.gz');
    writeFileSync(traversalPath, traversal);
    await expect(
      installManagedTool({ bin: 'gopls', managed: managedFor(traversal), archivePath: traversalPath, dataDir }),
    ).rejects.toThrow(/unsafe archive entry/);
    expect(existsSync(path.join(tempRoot, 'evil.txt'))).toBe(false);
    expect(resolveManagedToolBin('gopls', { version: '0.1.0', dataDir })).toBe(installed.binPath);

    const badChecksum = managedFor(tgz({ 'bin/gopls': 'other' }), { sha256: '0'.repeat(64) });
    const otherPath = path.join(tempRoot, 'other.tar.gz');
    writeFileSync(otherPath, tgz({ 'bin/gopls': 'other' }));
    await expect(
      installManagedTool({ bin: 'gopls', managed: badChecksum, archivePath: otherPath, dataDir }),
    ).rejects.toThrow(/checksum mismatch/);
    expect(resolveManagedToolBin('gopls', { version: '0.1.0', dataDir })).toBe(installed.binPath);

    const archiveNext = tgz({ 'bin/gopls': '#!/bin/sh\necho gopls-next\n' });
    const nextPath = path.join(tempRoot, 'gopls-next.tar.gz');
    writeFileSync(nextPath, archiveNext);
    const installedNext = await installManagedTool({
      bin: 'gopls',
      managed: { ...managedFor(archiveNext), version: '0.2.0' },
      archivePath: nextPath,
      dataDir,
    });
    expect(resolveManagedToolBin('gopls', { version: '0.1.0', dataDir })).toBeNull();
    expect(existsSync(installed.binPath)).toBe(false);
    expect(readFileSync(installedNext.binPath, 'utf-8')).toContain('gopls-next');
    expect(readManagedToolLedger(dataDir).tools.gopls?.[managedToolPlatformKey()]?.version).toBe('0.2.0');

    expect(await uninstallManagedTool('gopls', { dataDir })).toBe(true);
    expect(resolveManagedToolBin('gopls', { version: '0.2.0', dataDir })).toBeNull();
  });

  it('installs a gzipped single-binary archive', async () => {
    const payload = Buffer.from('single binary payload');
    const archive = gzipSync(payload);
    const archivePath = path.join(tempRoot, 'tool.gz');
    writeFileSync(archivePath, archive);
    const managed = {
      version: '0.1.0',
      license: 'MIT',
      archive: 'gz' as const,
      bin: 'tool',
      platforms: {
        [managedToolPlatformKey()]: {
          sha256: sha256(archive),
          sizeBytes: archive.length,
          archive: 'gz' as const,
        },
      },
    };
    const installed = await installManagedTool({ bin: 'tool', managed, archivePath, dataDir });
    expect(readFileSync(installed.binPath)).toEqual(payload);
    expect(await uninstallManagedTool('tool', { dataDir })).toBe(true);
  });

  it('rejects project-token callers on managed tool install and uninstall routes', { timeout: 30_000 }, async () => {
    const { Readable } = await import('node:stream');
    const { handleArchitectureRoutes } = await import('../routes/architecture/index.js');
    const { runWithCallerAuth } = await import('../caller-scope.js');
    const call = async (urlPath: string, body: unknown) => {
      const req = Readable.from([Buffer.from(JSON.stringify(body))]) as unknown as import('node:http').IncomingMessage;
      req.method = 'POST';
      let out: Record<string, unknown> = {};
      const res = {
        statusCode: 0,
        setHeader: () => undefined,
        writeHead: (code: number) => {
          res.statusCode = code;
        },
        end: (chunk?: unknown) => {
          out = typeof chunk === 'string' ? (JSON.parse(chunk) as Record<string, unknown>) : {};
        },
      };
      const url = new URL(urlPath, 'http://x');
      await runWithCallerAuth('project-token', () =>
        handleArchitectureRoutes(
          req,
          res as unknown as import('node:http').ServerResponse,
          { projects: { getById: () => ({ id: 1, path: tempRoot }) }, architecture: {} } as never,
          url.pathname,
          url,
        ),
      );
      return { status: res.statusCode, body: out };
    };
    const install = await call('/projects/1/architecture/providers/tools/install', { bin: 'gopls' });
    expect(install.status).toBe(403);
    expect(install.body.code).toBe('forbidden');
    const uninstall = await call('/projects/1/architecture/providers/tools/uninstall', { bin: 'gopls' });
    expect(uninstall.status).toBe(403);
    expect(uninstall.body.code).toBe('forbidden');
  });

  it('validates build metadata requirements and reports build-metadata-missing per project', async () => {
    const badDir = path.join(tempRoot, 'bad-metadata');
    writeProviderDir(badDir, { requires: { buildMetadata: [{ kind: 'unknown-build-file' }] } });
    const invalid = await validateProviderPackage(badDir, { source: 'settings-path' });
    expect(invalid.diagnostic.reasons.map((reason) => reason.code)).toContain('requires-invalid');

    const manifest = {
      requires: { buildMetadata: [{ kind: 'compile_commands', optional: true }] },
    } as unknown as import('@weavecode/core').ProviderManifest;
    const projectRoot = path.join(tempRoot, 'project');
    mkdirSync(projectRoot, { recursive: true });
    expect(missingBuildMetadata(manifest, projectRoot)).toEqual([
      expect.objectContaining({
        kind: 'compile_commands',
        file: 'compile_commands.json',
        optional: true,
        reason: expect.objectContaining({ code: 'build-metadata-missing' }),
      }),
    ]);
    writeFileSync(path.join(projectRoot, 'compile_commands.json'), '[]');
    expect(missingBuildMetadata(manifest, projectRoot)).toEqual([]);
  });

  it('resolves managed LSP binaries after PATH lookup and reports distinct diagnostics', async () => {
    const platformKey = managedToolPlatformKey();
    const toolName = 'wai-managed-gopls-test';
    const binPath = path.join(tempRoot, 'raw-bin');
    writeFileSync(binPath, 'tool payload');
    const managed = {
      version: '0.1.0',
      license: 'Apache-2.0',
      archive: 'none' as const,
      platforms: {
        [platformKey]: {
          sha256: sha256(Buffer.from('tool payload')),
          archive: 'none' as const,
          bin: toolName,
        },
      },
    };
    const manifest = {
      lsp: { command: toolName, args: ['serve'], languageId: 'go' },
      requires: { externalBins: [{ bin: toolName, managed }] },
    };
    const providerDir = path.join(tempRoot, 'provider');
    writeProviderDir(providerDir, manifest);

    const before = await validateProviderPackage(providerDir, { source: 'settings-path' });
    expect(before.diagnostic.status).toBe('degraded');
    expect(before.diagnostic.reasons.map((reason) => reason.code)).toContain('external-bin-missing');
    expect(before.diagnostic.managedTools?.[0]).toMatchObject({
      bin: toolName,
      version: '0.1.0',
      installed: false,
      platformSupported: true,
    });

    const envDataDir = path.join(tempRoot, 'env', 'data');
    const installed = await installManagedTool({ bin: toolName, managed, archivePath: binPath, dataDir: envDataDir });
    const after = await validateProviderPackage(providerDir, { source: 'settings-path' });
    expect(after.diagnostic.status).toBe('available');
    expect(after.diagnostic.managedTools?.[0]?.installed).toBe(true);
    expect(after.provider?.lspLaunch?.command).toBe(installed.binPath);
    expect(after.provider?.lspLaunch?.packageVersion).toBe('0.1.0');
  });
});
