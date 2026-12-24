import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ArchitectureService } from '../architecture/service.js';
import { DEFAULT_ARCHITECTURE_SETTINGS, type ArchitectureSettings } from '../settings/schema.js';
import { openDatabase } from '../../db/db.js';
import { ProjectRepository } from '../../repositories/projects.js';
import { KnowledgeService } from '../architecture/knowledge/knowledge-service.js';
import { LspClient, LspProviderHost } from '../architecture/providers/lsp-adapter.js';
import { resolveProviderRuntime } from '../architecture/providers/runtime.js';
import { validateProviderPackage } from '../architecture/providers/manifest.js';
import { ProviderHost } from '../architecture/providers/provider-host.js';
import { handleIngestedRecords } from '../../hooks/ingest-handler.js';
import { outboxPathOf, hookShardId } from '../../hooks/mirror.js';
import { DataBus } from '../data-bus.js';
import { HookEventBus } from '../../hooks/bus.js';
import type { ArchitectureModule, DocRef } from '@weavecode/core';
import { withTsProvider } from './provider-fixture.js';

const dirs: string[] = [];
const cleanups: Array<() => void> = [];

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
  vi.unstubAllGlobals();
  for (const fn of cleanups.splice(0)) {
    try {
      fn();
    } catch {
      /* ignore */
    }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

const DOC_REF: DocRef = { file: 'CLAUDE.md', section: '## Architecture', quote: '架构规则' };

function settings(overrides: Partial<ArchitectureSettings> = {}): ArchitectureSettings {
  return withTsProvider({
    ...DEFAULT_ARCHITECTURE_SETTINGS,
    cache: { ...DEFAULT_ARCHITECTURE_SETTINGS.cache },
    providers: { ...DEFAULT_ARCHITECTURE_SETTINGS.providers },
    semanticReview: { ...DEFAULT_ARCHITECTURE_SETTINGS.semanticReview },
    hookContext: { ...DEFAULT_ARCHITECTURE_SETTINGS.hookContext },
    runtimeEvidence: { ...(DEFAULT_ARCHITECTURE_SETTINGS.runtimeEvidence ?? { enabled: false, maxEntries: 1000 }) },
    ...overrides,
  });
}

function fixture(): string {
  const root = mk('wai-m5-');
  write(root, 'CLAUDE.md', '# x\n\n## Architecture\n\n- **架构规则**：src 不得引用 forbidden-pkg。\n');
  write(root, 'package.json', JSON.stringify({ name: 'm5', version: '1.0.0' }));
  write(root, 'src/a.ts', "import { b } from './b.js';\nexport function alpha() { return b; }\n");
  write(root, 'src/b.ts', 'export const b = 1;\n');
  return root;
}

describe('M5 LSP adapter and multi-language provider', () => {
  it('speaks Content-Length LSP over stdio, handles timeout, and closes cleanly', async () => {
    const dir = mk('wai-lsp-');
    const server = path.join(dir, 'fake-lsp.mjs');
    writeFileSync(
      server,
      `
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
    else if (msg.method === 'shutdown') respond({ jsonrpc: '2.0', id: msg.id, result: null });
    else if (msg.method === 'exit') process.exit(0);
  }
});
`,
      'utf8',
    );
    const client = new LspClient({ command: process.execPath, args: [server], cwd: dir, timeoutMs: 2000 });
    const init = (await client.initialize(dir)) as { capabilities?: Record<string, unknown> };
    expect(init.capabilities?.documentSymbolProvider).toBe(true);
    await expect(client.request('slow/test', {}, 30)).rejects.toThrow(/lsp-timeout/);
    await client.close();
    await expect(new LspClient({ command: 'definitely-not-a-real-lsp-binary-xyz', cwd: dir }).start()).rejects.toThrow(
      /lsp-spawn-failed/,
    );
  });

  it('collects semantic edges from implementation, type, hierarchy, and call-hierarchy LSP requests', async () => {
    const dir = mk('wai-lsp-semantic-');
    const server = path.join(dir, 'semantic-lsp.mjs');
    writeFileSync(
      server,
      `
const CRLF = String.fromCharCode(13, 10, 13, 10);
const send = (msg) => {
  const body = Buffer.from(JSON.stringify(msg), 'utf8');
  process.stdout.write('Content-Length: ' + body.length + CRLF);
  process.stdout.write(body);
};
let sourceUri = '';
let targetUri = '';
const symbol = (name, kind, line, uri) => ({
  name, kind, uri,
  range: { start: { line, character: 0 }, end: { line: line + 1, character: 1 } },
  selectionRange: { start: { line, character: 0 }, end: { line, character: 4 } },
});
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
      send({ jsonrpc: '2.0', id: msg.id, result: { capabilities: {
        documentSymbolProvider: true,
        implementationProvider: true,
        typeDefinitionProvider: true,
        typeHierarchyProvider: true,
        callHierarchyProvider: true,
      } } });
    } else if (msg.method === 'textDocument/didOpen') {
      sourceUri = msg.params.textDocument.uri;
      targetUri = sourceUri.replace('source.ts', 'target.ts');
    } else if (msg.method === 'textDocument/documentSymbol') {
      send({ jsonrpc: '2.0', id: msg.id, result: [
        { name: 'ClassA', kind: 5, range: { start: { line: 0, character: 0 }, end: { line: 5, character: 0 } }, selectionRange: { start: { line: 0, character: 6 }, end: { line: 0, character: 12 } } },
        { name: 'methodA', kind: 6, range: { start: { line: 2, character: 2 }, end: { line: 4, character: 3 } }, selectionRange: { start: { line: 2, character: 2 }, end: { line: 2, character: 9 } } },
      ] });
    } else if (msg.method === 'textDocument/implementation' || msg.method === 'textDocument/typeDefinition') {
      send({ jsonrpc: '2.0', id: msg.id, result: [{ uri: targetUri, range: { start: { line: 1, character: 0 }, end: { line: 1, character: 8 } } }] });
    } else if (msg.method === 'textDocument/prepareTypeHierarchy') {
      send({ jsonrpc: '2.0', id: msg.id, result: [symbol('ClassA', 5, 0, sourceUri)] });
    } else if (msg.method === 'typeHierarchy/supertypes') {
      send({ jsonrpc: '2.0', id: msg.id, result: [symbol('Base', 5, 1, targetUri)] });
    } else if (msg.method === 'textDocument/prepareCallHierarchy') {
      send({ jsonrpc: '2.0', id: msg.id, result: [symbol('methodA', 6, 2, sourceUri)] });
    } else if (msg.method === 'callHierarchy/outgoingCalls') {
      send({ jsonrpc: '2.0', id: msg.id, result: [{ to: symbol('callee', 12, 3, targetUri) }] });
    } else if (msg.method === 'shutdown') {
      send({ jsonrpc: '2.0', id: msg.id, result: null });
    } else if (msg.method === 'exit') process.exit(0);
  }
});
`,
      'utf8',
    );
    write(dir, 'source.ts', 'class ClassA {\n  methodA() { return 1; }\n}\n');
    write(dir, 'target.ts', 'class Base {\n  callee() {}\n}\n');
    const host = new LspProviderHost(
      {
        manifest: {
          id: 'test-semantic-lsp',
          languages: ['typescript'],
          analysisLevel: 'static-semantic',
          limits: { maxSymbolsPerFile: 100, maxEdgesPerFile: 100 },
        } as never,
        lspLaunch: { command: process.execPath, args: [server], packageName: 'fake', packageVersion: '1.0.0', languageId: 'typescript' },
        packageVersion: '1.0.0',
      },
      { workspaceRoot: dir, workspaceId: 'baseline' },
    );
    try {
      const detected = await host.detect();
      expect(detected.capabilities).toMatchObject({
        features: ['symbols', 'references', 'implements', 'calls', 'extends'],
      });
      const analyzed = await host.analyze({
        workspaceId: 'baseline',
        root: dir,
        files: [{ path: 'source.ts', contentHash: 'a'.repeat(64), language: 'typescript' }],
        workspaceFiles: [{ path: 'source.ts', contentHash: 'a'.repeat(64), sizeBytes: 40 }],
      });
      const files = analyzed.files as Array<{ edges: Array<Record<string, any>> }>;
      const edges = files[0].edges;
      const byRelation = (relation: string) => edges.find((e) => e.relation === relation);
      expect(byRelation('implements')?.resolutionStatus).toBe('partially-resolved');
      expect(byRelation('references')?.metadata?.lspMethod).toBe('typeDefinition');
      expect(byRelation('extends')?.metadata?.lspMethod).toBe('typeHierarchy');
      expect(byRelation('calls')?.metadata?.lspMethod).toBe('callHierarchy');
      for (const relation of ['implements', 'references', 'extends', 'calls']) {
        const edge = byRelation(relation);
        expect(edge?.origin).toBe('lsp');
        expect(edge?.to?.file).toBe('target.ts');
        expect(edge?.metadata?.targetRange?.startLine).toBeGreaterThan(0);
      }
    } finally {
      await host.shutdown();
    }
  });

  it('cancels an in-flight LSP request, restarts after a crash, and leaves no child process', async () => {
    const dir = mk('wai-lsp-crash-');
    const server = path.join(dir, 'crash-lsp.mjs');
    writeFileSync(
      server,
      `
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
    else if (msg.method === 'slow/test') continue;
    else if (msg.method === 'crash/test') process.exit(1);
    else if (msg.method === 'shutdown') respond({ jsonrpc: '2.0', id: msg.id, result: null });
    else if (msg.method === 'exit') process.exit(0);
  }
});
`,
      'utf8',
    );
    const client = new LspClient({ command: process.execPath, args: [server], cwd: dir, timeoutMs: 2000 });
    try {
      await client.initialize(dir);
      const controller = new AbortController();
      const slow = client.request('slow/test', {}, 2000, controller.signal);
      setTimeout(() => controller.abort(), 20);
      await expect(slow).rejects.toThrow(/request-cancelled/);
      const crashedPid = client.pid;
      await expect(client.request('crash/test', {}, 2000)).rejects.toThrow(/lsp-exited/);
      if (crashedPid) {
        await new Promise((r) => setTimeout(r, 30));
        expect(() => process.kill(crashedPid, 0)).toThrow();
      }
      const init = (await client.initialize(dir)) as { capabilities?: Record<string, unknown> };
      expect(init.capabilities?.documentSymbolProvider).toBe(true);
    } finally {
      await client.close();
    }
  });


  it('validates and runs the python provider through the shared provider host', async () => {
    const pkgDir = path.resolve('packages/weave-provider-python');
    const validated = await validateProviderPackage(pkgDir, { source: 'prefix' });
    expect(validated.diagnostic.status).toBe('available');
    expect(validated.provider).toBeTruthy();
    const root = mk('wai-py-');
    write(root, 'app.py', 'import os\n\nclass Greeter:\n    pass\n\ndef hello():\n    return 1\n');
    const host = new ProviderHost(
      {
        manifest: validated.provider!.manifest,
        entryPath: validated.provider!.entryPath,
        packageVersion: validated.provider!.packageVersion,
      },
      { workspaceRoot: root },
    );
    await host.start();
    const detected = await host.detect();
    expect(detected).toMatchObject({ available: true, analysisLevel: 'syntax' });
    const hash = 'b'.repeat(64);
    await host.openWorkspace({
      workspaceSetHash: 'py-test',
      files: [{ path: 'app.py', contentHash: hash, sizeBytes: 80 }],
      reset: true,
    });
    const analyzed = await host.analyze({
      workspaceId: 'baseline',
      root,
      mode: 'syntax',
      files: [{ path: 'app.py', contentHash: hash, language: 'python' }],
    });
    const files = analyzed.files as Array<Record<string, unknown>>;
    expect(files[0]).toMatchObject({ file: 'app.py', status: 'ok' });
    const symbols = files[0].symbols as Array<Record<string, unknown>>;
    expect(symbols.some((s) => s.name === 'Greeter' && s.kind === 'class')).toBe(true);
    expect(symbols.some((s) => s.name === 'hello' && s.kind === 'function')).toBe(true);
    expect((files[0].edges as Array<Record<string, unknown>>).some((e) => (e.to as { ref?: string })?.ref === 'os')).toBe(true);
    await host.shutdown();
  });

  it('discovers and analyzes with the pyright LSP manifest package', async () => {
    const pkgDir = path.resolve('packages/weave-provider-pyright');
    const validated = await validateProviderPackage(pkgDir, { source: 'settings-path' });
    expect(validated.diagnostic.status).toBe('available');
    expect(validated.provider?.lspLaunch?.packageName).toBe('pyright');
    const root = mk('wai-pyright-');
    write(root, 'app.py', 'class Greeter:\n    def hello(self):\n        return 1\n');
    const runtime = await resolveProviderRuntime(
      root,
      'baseline',
      { extraPaths: [pkgDir], extraPackages: [], disabled: [] },
      { force: true },
    );
    try {
      const provider = runtime.activeProviderForLanguage('python', '.py');
      expect(provider?.manifest.id).toBe('python-pyright');
      const hash = 'c'.repeat(64);
      const result = await runtime.analyze(
        provider!,
        [{ file: 'app.py', contentHash: hash, language: 'python', sizeBytes: 60 }],
        [{ path: 'app.py', blobHash: hash, sizeBytes: 60 }],
      );
      const file = result.results.get('app.py');
      expect(file?.symbols.some((s) => s.name === 'Greeter' && s.identityQuality === 'lsp-symbol')).toBe(true);
      expect(file?.symbols.some((s) => s.name === 'hello')).toBe(true);
    } finally {
      await runtime.close();
    }
  }, 60000);
});

describe('M5 health/map/runtime evidence and M3-07 hook/prefilter', () => {
  it('serves health/map, enforces runtime evidence authorization and labeling, and injects only approved hook context', async () => {
    const mainDb = openDatabase(':memory:');
    const projects = new ProjectRepository(mainDb);
    const root = fixture();
    const projectId = projects.register({ path: root, name: 'm5', token: 'tok', source: 'init' }).id;
    const svcSettings = settings({ hookContext: { enabled: true, maxChars: 260 } });
    const service = new ArchitectureService({
      projects,
      getSettings: () => svcSettings,
      getAiSettings: () => ({ baseUrl: 'https://ai.example/v1', model: 'mock' }),
      getAiKey: () => 'k',
    });
    cleanups.push(() => {
      service.close();
      mainDb.close();
    });
    await service.indexAndWait(projectId);
    const knowledge = await service.knowledgeFor(projectId);
    const t = '2026-12-22T00:00:00.000Z';
    const module: ArchitectureModule = {
      schemaVersion: 1,
      id: 'mod:a',
      name: 'A',
      description: 'a',
      responsibility: [],
      includedPaths: ['src/**'],
      allowedDependencies: [],
      forbiddenDependencies: ['forbidden-pkg'],
      status: 'approved',
      evidenceRefs: [],
      docRefs: [DOC_REF],
      decisionRefs: [],
      revision: 1,
      createdAt: t,
      updatedAt: t,
    };
    const created = await knowledge.createProposal({
      kind: 'module',
      title: 'A',
      summary: 'a',
      proposedValue: module as unknown as Record<string, unknown>,
      rationale: 'r',
      docRefs: [DOC_REF],
    });
    await knowledge.decideProposal(created.proposal.id, { decision: 'accept', etag: created.etag, actor: { authType: 'local-token' } });
    const update = await knowledge.createProposal({
      kind: 'module',
      title: 'A update',
      summary: 'update',
      targetRef: 'module:mod:a',
      proposedValue: { ...module, description: 'changed' } as unknown as Record<string, unknown>,
      rationale: 'r',
      docRefs: [DOC_REF],
    });
    expect(knowledge.currentTargetValue(update.proposal)).toMatchObject({ id: 'mod:a', description: 'a' });
    // unapproved proposal must not leak into hook context
    await knowledge.createProposal({
      kind: 'module',
      title: 'PendingModule',
      summary: 'pending',
      proposedValue: { schemaVersion: 1, id: 'mod:pending', name: 'PendingModule' },
      rationale: 'r',
      docRefs: [DOC_REF],
    });
    const ctx = await service.workspaceOps.hookContextFor(projectId);
    expect(ctx).toContain('[wai]');
    expect(ctx).toContain('mod:a');
    expect(ctx).not.toContain('PendingModule');
    expect(ctx!.length).toBeLessThanOrEqual(260);

    const health = await service.workspaceOps.health(projectId);
    expect((health.metrics as Array<Record<string, unknown>>).every((m) => 'formulaVersion' in m)).toBe(true);
    const map = await service.workspaceOps.map(projectId, { limit: '1', depth: '2' });
    expect(map).toMatchObject({ workspaceId: 'baseline', caps: expect.any(Object), truncated: expect.any(Boolean) });
    expect(map.nodes).toEqual(expect.any(Array));

    await expect(service.workspaceOps.ingestRuntimeEvidence(projectId, { authorized: true, entries: [{ subjectRef: 'x' }] })).rejects.toMatchObject({
      code: 'runtime-evidence-disabled',
    });
    await expect(service.workspaceOps.proposeRuntimeEvidence(projectId, { subjectRef: 'x' })).rejects.toMatchObject({
      code: 'runtime-evidence-disabled',
    });
    svcSettings.runtimeEvidence = { enabled: true, maxEntries: 10 };
    await expect(service.workspaceOps.ingestRuntimeEvidence(projectId, { entries: [{ subjectRef: 'x' }] })).rejects.toMatchObject({
      code: 'runtime-evidence-unauthorized',
      status: 403,
    });
    const ingested = await service.workspaceOps.ingestRuntimeEvidence(projectId, {
      authorized: true,
      entries: [{ subjectRef: 'runtime:a', predicate: 'observed-runtime', objectRef: 'x', confidence: 0.9 }],
    });
    expect(ingested.inserted).toBe(1);
    const ev = await service.evidence(projectId, { source: 'runtime' });
    const items = ev.items as Array<Record<string, unknown>>;
    expect(items.length).toBe(1);
    expect(items[0]).toMatchObject({ source: 'runtime', analysisLevel: 'runtime-evidence' });

    const proposed = await service.workspaceOps.proposeRuntimeEvidence(
      projectId,
      { subjectRef: 'module:mod:a', predicate: 'runtime-entrypoint', location: 'cmd:pnpm dev', rationale: 'user confirmed' },
      'project-token',
    );
    const pending = proposed.proposal as Record<string, unknown>;
    expect(pending).toMatchObject({ status: 'pending', createdBy: 'project-token', subjectRef: 'module:mod:a' });
    const proposalId = String(pending.proposalId);
    const list = await service.workspaceOps.listRuntimeEvidenceProposals(projectId, { status: 'pending' });
    expect((list.items as unknown[]).length).toBe(1);
    expect(list.counts).toMatchObject({ pending: 1, approved: 0, rejected: 0 });
    const approved = await service.workspaceOps.decideRuntimeEvidenceProposal(
      projectId,
      proposalId,
      { decision: 'approve', reason: 'verified' },
      'project-token',
    );
    expect(approved.proposal).toMatchObject({ status: 'approved', decidedBy: 'project-token' });
    expect(typeof approved.evidenceId).toBe('string');
    const evAfter = await service.evidence(projectId, { source: 'runtime' });
    expect((evAfter.items as unknown[]).length).toBe(2);
    await expect(
      service.workspaceOps.decideRuntimeEvidenceProposal(projectId, proposalId, { decision: 'reject' }, 'local-token'),
    ).rejects.toMatchObject({ code: 'proposal-already-decided', status: 409 });
    const rejectedProposal = await service.workspaceOps.proposeRuntimeEvidence(projectId, { subjectRef: 'src/a.ts' }, 'project-token');
    const rejectedId = String((rejectedProposal.proposal as Record<string, unknown>).proposalId);
    const rejected = await service.workspaceOps.decideRuntimeEvidenceProposal(
      projectId,
      rejectedId,
      { decision: 'reject', reason: 'not reliable' },
      'local-token',
    );
    expect(rejected.proposal).toMatchObject({ status: 'rejected', decisionReason: 'not reliable' });
    expect((await service.evidence(projectId, { source: 'runtime' })).items as unknown[]).toHaveLength(2);
    await service.indexAndWait(projectId, 'full');
    expect((await service.evidence(projectId, { source: 'runtime' })).items as unknown[]).toHaveLength(2);
    const ctxAfter = await service.changeContext(projectId, { files: 'src/a.ts' });
    expect(ctxAfter.runtimeEvidence).toEqual(
      expect.arrayContaining([expect.objectContaining({ subjectRef: 'module:mod:a', predicate: 'runtime-entrypoint' })]),
    );
    const impactAfter = await service.impact(projectId, { files: ['src/a.ts'] });
    expect(impactAfter.runtimeEvidence).toEqual(
      expect.arrayContaining([expect.objectContaining({ subjectRef: 'module:mod:a', predicate: 'runtime-entrypoint' })]),
    );
  });

  it('publishes ephemeral architecture activity for edited files mapped to graph nodes', async () => {
    const mainDb = openDatabase(':memory:');
    const projects = new ProjectRepository(mainDb);
    const root = fixture();
    const projectId = projects.register({ path: root, name: 'm5act', token: 'tok-act', source: 'init' }).id;
    const dataBus = new DataBus();
    const hookBus = new HookEventBus();
    const service = new ArchitectureService({ projects, getSettings: () => settings(), dataBus, hookBus });
    cleanups.push(() => {
      service.close();
      mainDb.close();
    });
    await service.indexAndWait(projectId);
    const frames: Array<{ key: string; payload?: unknown }> = [];
    dataBus.subscribe((frame) => frames.push(frame));
    hookBus.emit({
      kind: 'event.ingested',
      eventId: 1,
      projectId,
      sessionId: null,
      eventType: 'PostToolUse',
      editedFile: path.join(root, 'src', 'a.ts'),
      at: new Date().toISOString(),
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    const activity = frames.filter((f) => f.key === 'architectureActivity');
    expect(activity).toHaveLength(1);
    expect(activity[0]!.payload).toMatchObject({
      projectId,
      filePath: 'src/a.ts',
      nodeId: 'unmapped:src',
      nodeKind: 'module',
    });
    hookBus.emit({
      kind: 'event.ingested',
      eventId: 2,
      projectId,
      sessionId: null,
      eventType: 'PostToolUse',
      editedFile: path.join(path.dirname(root), 'outside.ts'),
      at: new Date().toISOString(),
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(frames.filter((f) => f.key === 'architectureActivity')).toHaveLength(1);
  });

  it('records audit outcomes with hook interceptions, code fix rate, and explainable health metrics', async () => {
    const mainDb = openDatabase(':memory:');
    const projects = new ProjectRepository(mainDb);
    const root = fixture();
    const projectId = projects.register({ path: root, name: 'm5a', token: 'tok-audit', source: 'init' }).id;
    const service = new ArchitectureService({ projects, getSettings: () => settings() });
    cleanups.push(() => {
      service.close();
      mainDb.close();
    });
    await service.indexAndWait(projectId);
    const snapshot = (await service.queries.status(projectId, { lazy: false })).index as Record<string, unknown>;
    const snapshotId = String(snapshot.activeSnapshotId);
    const make = (violations: Array<Record<string, unknown>>) => ({
      projectId,
      snapshotId,
      workspaceId: 'baseline',
      evaluatedRuleIds: ['bad.import'],
      status: 'completed' as const,
      violations: violations as never,
      observations: [],
      insufficientEvidence: [],
      suppressedByException: [],
      notApplicableRuleIds: [],
    });
    const violation = {
      ruleId: 'bad.import',
      severity: 'error',
      enforcement: 'mandatory',
      subjectRef: 'file:src/a.ts:1',
      location: { file: 'src/a.ts', line: 1 },
      evidenceKeys: ['e1'],
      message: 'forbidden import',
    };
    const before = await service.workspaceOps.auditOutcomes(projectId);
    expect(before.hooks).toMatchObject({ checks: 0, blocked: 0, interceptionRate: null });
    expect(before.codeFix).toMatchObject({ rate: null, reasonCode: 'need-two-full-checks' });
    const healthBefore = await service.workspaceOps.health(projectId);
    expect((healthBefore.metrics as Array<Record<string, unknown>>).find((m) => m.id === 'audit-hook-interceptions')).toMatchObject({
      value: null,
      status: 'na',
    });
    await service.workspaceOps.recordAuditCheck(projectId, make([violation]), { trigger: 'hook', scopeKind: 'full', blocked: true });
    const first = await service.workspaceOps.auditOutcomes(projectId);
    expect(first.hooks).toMatchObject({ checks: 1, blocked: 1, interceptionRate: 1 });
    expect(first.codeFix).toMatchObject({ rate: null, reasonCode: 'need-two-full-checks' });
    await service.workspaceOps.recordAuditCheck(projectId, make([]), { trigger: 'cli', scopeKind: 'full', blocked: false });
    const second = await service.workspaceOps.auditOutcomes(projectId);
    expect(second.codeFix).toMatchObject({ rate: 1, resolved: 1, stillOpen: 0, newViolations: 0, reasonCode: null });
    expect(second.recent[0]).toMatchObject({ trigger: 'cli', resolved: 1, stillOpen: 0, newViolations: 0 });
    const health = await service.workspaceOps.health(projectId);
    const metrics = health.metrics as Array<Record<string, unknown>>;
    expect(metrics.find((m) => m.id === 'audit-hook-interceptions')).toMatchObject({ value: 1, status: 'ok' });
    expect(metrics.find((m) => m.id === 'audit-code-fix-rate')).toMatchObject({ value: 1, status: 'ok' });
    expect(metrics.every((m) => typeof m.formulaVersion === 'string')).toBe(true);
    await service.workspaceOps.recordAuditCheck(projectId, make([violation]), { trigger: 'hook', scopeKind: 'changed', blocked: true });
    const third = await service.workspaceOps.auditOutcomes(projectId);
    expect(third.hooks).toMatchObject({ checks: 2, blocked: 2, interceptionRate: 1 });
    expect(third.codeFix.rate).toBe(1);
    expect(third.recent[0]).toMatchObject({ trigger: 'hook', scopeKind: 'changed', blocked: true, resolved: null });
  });

  it('injects hook context only on injectable events and decision prefilter can skip expensive review', async () => {
    const hooksDir = mk('wai-hooks-');
    const mainDb = openDatabase(':memory:');
    const projects = new ProjectRepository(mainDb);
    const root = fixture();
    const project = projects.register({ path: root, name: 'm5h', token: 'tok-hook', source: 'init' });
    const sent: string[] = [];
    const rec = (eventType: string, source: string) => ({
      eventId: 1,
      projectId: project.id,
      input: { projectId: project.id, source, eventType, sessionId: 's1', payload: JSON.stringify({ eventType, raw: {} }) },
    });
    handleIngestedRecords(
      {
        projects,
        hooksDir,
        hookContext: () => '[wai] approved only',
      },
      [rec('UserPromptSubmit', 'claude'), rec('PreToolUse', 'codex')],
    );
    await new Promise((r) => setTimeout(r, 20));
    const outbox = outboxPathOf(hooksDir, hookShardId(project.token));
    const text = readdirSync(path.dirname(outbox)).includes(path.basename(outbox)) ? readFileSync(outbox, 'utf8') : '';
    expect(text).toContain('[wai] approved only');
    expect(text.split('\n').filter(Boolean).length).toBe(1);
    // failure isolation: throwing hook context does not throw ingest
    expect(() =>
      handleIngestedRecords(
        {
          projects,
          hooksDir,
          hookContext: () => {
            throw new Error('boom');
          },
        },
        [rec('UserPromptSubmit', 'claude')],
      ),
    ).not.toThrow();

    const svcSettings = settings({
      semanticReview: { ...DEFAULT_ARCHITECTURE_SETTINGS.semanticReview, enabled: true, maxRunsPerHour: 5 },
    });
    let calls = 0;
    const fetchMock = vi.fn(async () => {
      calls += 1;
      return new Response(JSON.stringify({ choices: [{ message: { content: '{"proposals":[]}' } }] }));
    });
    vi.stubGlobal('fetch', fetchMock);
    const service = new ArchitectureService({
      projects,
      getSettings: () => svcSettings,
      getAiSettings: () => ({ baseUrl: 'https://ai.example/v1', model: 'mock' }),
      getAiKey: () => 'k',
      decisionModel: { ask: async () => ({ boundary: 0.1 }) },
    });
    cleanups.push(() => {
      service.close();
      mainDb.close();
    });
    await service.indexAndWait(project.id);
    const enq = await service.enqueueSemanticReview(
      project.id,
      { targets: { files: ['src/a.ts'] } },
      { authType: 'local-token', at: new Date().toISOString() },
    );
    let job = (await service.semanticReviewJob(project.id, enq.jobId)).job as Record<string, unknown>;
    for (let i = 0; i < 100 && (job.status === 'queued' || job.status === 'running'); i += 1) {
      await new Promise((r) => setTimeout(r, 10));
      job = (await service.semanticReviewJob(project.id, enq.jobId)).job as Record<string, unknown>;
    }
    expect(job.status).toBe('succeeded');
    expect(job.prefilter).toMatchObject({ decision: 'skipped-by-prefilter' });
    expect(calls).toBe(0);
  });
});
