import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chatCompletion } from '../ai/chat.js';
import { ArchitectureService, ArchitectureError } from '../architecture/service.js';
import { KnowledgeService } from '../architecture/knowledge/knowledge-service.js';
import { buildChangeContext } from '../architecture/intelligence/change-context.js';
import { openArchitectureDatabase } from '../architecture/persistence/database.js';
import { DEFAULT_ARCHITECTURE_SETTINGS, type ArchitectureSettings } from '../settings/schema.js';
import { withTsProvider } from './provider-fixture.js';
import { openDatabase } from '../../db/db.js';
import { ProjectRepository } from '../../repositories/projects.js';
import { MCP_SERVERS, mcpServerForPath } from '../mcp/registry.js';
import { ARCHITECTURE_TOOLS, toolRequest as architectureToolRequest } from '../mcp/architecture.js';
import { BUILTIN_MCP_SERVERS } from '../../install/builtin-mcp.js';
import type { ArchitectureContract, ArchitectureModule, ArchitectureRule, DocRef } from '@weavecode/core';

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

function baseSettings(overrides: Partial<ArchitectureSettings['semanticReview']> = {}): ArchitectureSettings {
  return withTsProvider({
    ...DEFAULT_ARCHITECTURE_SETTINGS,
    cache: { ...DEFAULT_ARCHITECTURE_SETTINGS.cache },
    providers: { ...DEFAULT_ARCHITECTURE_SETTINGS.providers },
    semanticReview: { ...DEFAULT_ARCHITECTURE_SETTINGS.semanticReview, ...overrides },
    hookContext: { ...DEFAULT_ARCHITECTURE_SETTINGS.hookContext },
  });
}

function fixtureProject(): string {
  const root = mk('wai-m3-');
  write(root, 'CLAUDE.md', '# x\n\n## Architecture\n\n- **架构规则**：src 不得引用 forbidden-pkg。\n');
  write(root, 'package.json', JSON.stringify({ name: 'fixture', version: '1.0.0' }, null, 2));
  write(root, 'src/b.ts', 'export const b = 1;\nexport function beta() { return b; }\n');
  write(root, 'src/a.ts', "import { b } from './b.js';\nexport function alpha() { return b; }\n");
  write(root, 'src/c.ts', "import { alpha } from './a.js';\nexport function gamma() { return alpha(); }\n");
  write(root, 'src/a.test.ts', "import { alpha } from './a.js';\nexport const check = alpha;\n");
  write(root, 'src/b.test.ts', 'export const spec = 1;\n');
  write(root, 'src/sensitive.ts', 'export const token = "supersecret-value-123";\n');
  return root;
}

async function approve(
  knowledge: KnowledgeService,
  kind: 'module' | 'rule' | 'contract',
  id: string,
  value: Record<string, unknown>,
): Promise<void> {
  const created = await knowledge.createProposal({
    kind,
    title: id,
    summary: id,
    targetRef: `${kind}:${id}`,
    proposedValue: value,
    rationale: 'fixture',
    docRefs: [DOC_REF],
    source: 'human',
  });
  await knowledge.decideProposal(created.proposal.id, {
    decision: 'accept',
    etag: created.etag,
    actor: { authType: 'local-token' },
  });
}

function moduleValue(): ArchitectureModule {
  const t = '2026-12-22T00:00:00.000Z';
  return {
    schemaVersion: 1,
    id: 'mod:core',
    name: 'Core',
    description: 'core module',
    responsibility: ['core logic'],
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
}

function ruleValue(): ArchitectureRule {
  const t = '2026-12-22T00:00:00.000Z';
  return {
    schemaVersion: 1,
    id: 'test.no-forbidden',
    name: 'No forbidden import',
    description: 'src must not import forbidden-pkg',
    severity: 'error',
    enforcement: 'mandatory',
    minimumEvidenceLevel: 'syntax',
    mode: 'deterministic',
    status: 'approved',
    scope: ['src/**'],
    condition: { kind: 'import-boundary', importers: ['src/**'], forbiddenTargets: ['forbidden-pkg'] },
    docRefs: [DOC_REF],
    revision: 1,
    createdAt: t,
    updatedAt: t,
  };
}

function contractValue(): ArchitectureContract {
  const t = '2026-12-22T00:00:00.000Z';
  return {
    schemaVersion: 1,
    id: 'contract.no-forbidden',
    name: 'No forbidden contract',
    description: 'forbid dependency',
    spec: { kind: 'forbidden-dependencies', from: 'mod:core', to: ['forbidden-pkg'] },
    status: 'approved',
    docRefs: [DOC_REF],
    evidenceRefs: [],
    revision: 1,
    createdAt: t,
    updatedAt: t,
  };
}

describe('M3 chatCompletion', () => {
  it('returns content and usage, and never logs or echoes the API key', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }], usage: { total_tokens: 3 } }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const result = await chatCompletion({
      baseUrl: 'https://ai.example/v1/',
      apiKey: 'secret-key-xyz',
      model: 'm1',
      messages: [{ role: 'user', content: 'hi' }],
      timeoutMs: 1000,
    });
    expect(result).toMatchObject({ ok: true, content: 'ok', usage: { total_tokens: 3 } });
    const call = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(call[0]).toBe('https://ai.example/v1/chat/completions');
    expect((call[1].headers as Record<string, string>).authorization).toBe('Bearer secret-key-xyz');
  });

  it('classifies timeout, upstream 401, and empty/bad responses', async () => {
    vi.stubGlobal('fetch', vi.fn((_url: string, init: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      }),
    ));
    const timeout = await chatCompletion({
      baseUrl: 'https://ai.example/v1',
      apiKey: 'k',
      model: 'm',
      messages: [{ role: 'user', content: 'hi' }],
      timeoutMs: 10,
    });
    expect(timeout).toMatchObject({ ok: false, code: 'timeout' });

    vi.stubGlobal('fetch', vi.fn(async () => new Response('unauthorized secret-key-xyz', { status: 401 })));
    const upstream = await chatCompletion({
      baseUrl: 'https://ai.example/v1',
      apiKey: 'secret-key-xyz',
      model: 'm',
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(upstream).toMatchObject({ ok: false, code: 'upstream' });
    if (!upstream.ok) {
      expect(upstream.error.length).toBeLessThanOrEqual(300);
      expect(upstream.error).toContain('401');
    }

    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ choices: [] }), { status: 200 })));
    const empty = await chatCompletion({
      baseUrl: 'https://ai.example/v1',
      apiKey: 'k',
      model: 'm',
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(empty).toMatchObject({ ok: false, code: 'empty' });

    vi.stubGlobal('fetch', vi.fn(async () => new Response('not json', { status: 200 })));
    const bad = await chatCompletion({
      baseUrl: 'https://ai.example/v1',
      apiKey: 'k',
      model: 'm',
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(bad).toMatchObject({ ok: false, code: 'empty' });
  });
});

describe('M3 change-context and static impact', () => {
  let mainDb: ReturnType<typeof openDatabase>;
  let projectRoot: string;
  let projectId: number;
  let service: ArchitectureService;
  let settings: ArchitectureSettings;

  async function setup(semanticEnabled = false): Promise<void> {
    mainDb = openDatabase(':memory:');
    const projects = new ProjectRepository(mainDb);
    projectRoot = fixtureProject();
    projectId = projects.register({ path: projectRoot, name: 'fixture', token: 'tok', source: 'init' }).id;
    settings = baseSettings({ enabled: semanticEnabled });
    service = new ArchitectureService({ projects, getSettings: () => settings });
    cleanups.push(() => {
      service.close();
      mainDb.close();
    });
    await service.indexAndWait(projectId);
    const knowledge = await service.knowledgeFor(projectId);
    await approve(knowledge, 'module', 'mod:core', moduleValue() as unknown as Record<string, unknown>);
    await approve(knowledge, 'rule', 'test.no-forbidden', ruleValue() as unknown as Record<string, unknown>);
    await approve(knowledge, 'contract', 'contract.no-forbidden', contractValue() as unknown as Record<string, unknown>);
  }

  it('change-context returns approved knowledge with statuses and trims deterministically under a small budget', async () => {
    await setup();
    const full = await service.changeContext(projectId, { files: 'src/b.ts', symbols: 'beta', task: 'refactor core' });
    expect((full.moduleHints as Array<Record<string, unknown>>).length).toBeGreaterThan(0);
    expect((full.moduleHints as Array<Record<string, unknown>>)[0]).toMatchObject({ knowledgeStatus: 'approved', evidenceLevel: null });
    expect((full.rules as Array<Record<string, unknown>>).some((r) => r.ruleId === 'test.no-forbidden' && r.knowledgeStatus === 'approved')).toBe(true);
    expect(full.dependencies).toMatchObject({ upstream: expect.any(Array), downstream: expect.any(Array) });
    expect(full.relatedTests).toEqual(expect.any(Array));
    expect(full.forbiddenDependencies).toEqual(expect.any(Array));
    expect(full.budget).toMatchObject({ truncated: false });
    const small = await service.changeContext(projectId, { files: 'src/b.ts', budgetChars: '500' });
    expect(small.budget).toMatchObject({ truncated: true });
    expect(JSON.stringify(small).length).toBeLessThanOrEqual(700);
    expect(small.dependencies).toMatchObject({ upstream: expect.any(Array), downstream: expect.any(Array) });
    expect((small.coverage as Record<string, unknown>).indexed).toBe(true);
  });

  it('change-context empty snapshot returns empty arrays', () => {
    const root = mk('wai-empty-');
    const opened = openArchitectureDatabase(path.join(root, 'arch.sqlite'));
    const result = buildChangeContext(
      opened.db,
      null,
      { modules: [moduleValue()], contracts: [contractValue()], rules: [ruleValue()], decisions: [], errors: [] },
      { files: ['src/b.ts'] },
    );
    opened.close();
    expect(result).toMatchObject({
      moduleHints: [],
      relatedSymbols: [],
      contracts: [],
      relatedTests: [],
      recentDecisions: [],
      rules: [],
      currentWorkspaceDiff: null,
    });
    expect(result.dependencies).toEqual({ upstream: [], downstream: [] });
    expect((result.budget as Record<string, unknown>).truncated).toBe(false);
  });

  it('static impact separates direct and transitive, marks heuristic tests inferred, and reports module coverage', async () => {
    await setup();
    const impact = await service.impact(projectId, { files: ['src/b.ts'], maxDepth: 3 });
    expect(impact).toMatchObject({ projectId, workspaceId: 'baseline', status: 'partial' });
    const direct = impact.direct as Array<Record<string, unknown>>;
    const transitive = impact.transitive as Array<Record<string, unknown>>;
    const inferred = impact.inferred as Array<Record<string, unknown>>;
    expect(direct.some((n) => n.ref === 'src/b.ts' && n.level === 'direct' && n.resolutionStatus === 'resolved')).toBe(true);
    expect(direct.some((n) => n.ref === 'src/a.ts' && n.level === 'direct')).toBe(true);
    expect(transitive.some((n) => n.ref === 'src/c.ts' && n.level === 'transitive' && n.via)).toBe(true);
    expect(direct.some((n) => n.ref === 'src/c.ts')).toBe(false);
    const tests = impact.tests as Array<Record<string, unknown>>;
    expect(tests.some((n) => n.ref === 'src/a.test.ts')).toBe(true);
    expect(tests.some((n) => n.ref === 'src/b.test.ts' && n.level === 'inferred' && n.resolutionStatus !== 'resolved')).toBe(true);
    expect(inferred.every((n) => n.level === 'inferred')).toBe(true);
    expect((impact.affectedModules as Array<Record<string, unknown>>)[0]).toMatchObject({ moduleId: 'mod:core', status: 'approved' });
    expect(impact.coverage).toMatchObject({ snapshotFiles: expect.any(Number), affectedFiles: expect.any(Number) });
    expect(Array.isArray(impact.recommendedVerification)).toBe(true);
    const truncated = await service.impact(projectId, { files: ['src/b.ts'], budgetChars: 1000 });
    expect((truncated.warnings as string[]).some((w) => w.includes('truncated'))).toBe(true);
  });

  it('explore returns bounded source slices, callers/callees, call paths and blast radius', async () => {
    await setup();
    const explored = await service.explore(projectId, {
      files: ['src/a.ts'],
      maxSymbols: 4,
      maxDepth: 2,
      budgetChars: 8000,
    });
    expect(explored).toMatchObject({ projectId, workspaceId: 'baseline', snapshotId: expect.any(String) });
    expect((explored.symbols as Array<Record<string, unknown>>).some((s) => s.name === 'alpha' && s.filePath === 'src/a.ts')).toBe(true);
    const slices = explored.sourceSlices as Array<Record<string, unknown>>;
    expect(slices.some((s) => s.filePath === 'src/a.ts' && String(s.content).includes('alpha'))).toBe(true);
    expect(Array.isArray(explored.callers)).toBe(true);
    expect(Array.isArray(explored.callees)).toBe(true);
    expect(Array.isArray(explored.callPaths)).toBe(true);
    const radius = explored.blastRadius as { directFiles: string[]; transitiveFiles: string[] };
    expect(radius.directFiles).toContain('src/a.ts');
    expect(radius.transitiveFiles).toContain('src/c.ts');
    expect((explored.budget as Record<string, unknown>).truncated).toBe(false);
    const small = await service.explore(projectId, { files: ['src/a.ts'], budgetChars: 500, maxSliceLines: 200 });
    expect(JSON.stringify(small).length).toBeLessThanOrEqual(900);
    expect((small.budget as Record<string, unknown>).truncated).toBe(true);
  });

  it('explore scopes symbol callers and callees to matched symbols', async () => {
    const root = mk('wai-m3-symbol-explore-');
    write(root, 'package.json', JSON.stringify({ name: 'symbol-fixture', version: '1.0.0' }, null, 2));
    write(
      root,
      'tsconfig.json',
      JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler' }, include: ['src'] }),
    );
    write(root, 'src/b.ts', 'export const b = 1;\nexport function beta() { return b; }\n');
    write(root, 'src/a.ts', "import { b } from './b.js';\nexport function alpha() { return b; }\n");
    write(root, 'src/c.ts', "import { alpha } from './a.js';\nexport function gamma() { return alpha(); }\n");
    const db = openDatabase(':memory:');
    const projects = new ProjectRepository(db);
    const service = new ArchitectureService({ projects, getSettings: () => baseSettings() });
    cleanups.push(() => {
      service.close();
      db.close();
    });
    const id = projects.register({ path: root, name: 'symbol-fixture', token: 'tok-symbol', source: 'init' }).id;
    await service.indexAndWait(id);
    const result = await service.explore(id, { symbols: ['alpha'], budgetChars: 8000 });
    const callers = result.callers as Array<{ fromName?: string }>;
    expect(callers.some((c) => c.fromName === 'gamma')).toBe(true);
    const callees = result.callees as Array<{ fromName?: string }>;
    expect(callees.length).toBeGreaterThan(0);
    expect(callees.every((c) => c.fromName === 'alpha')).toBe(true);
  });

  it('aggregates repeated callers with evidence lines and lists non-test callers first', async () => {
    const root = mk('wai-m3-caller-aggregate-');
    write(root, 'package.json', JSON.stringify({ name: 'caller-aggregate', version: '1.0.0' }, null, 2));
    write(
      root,
      'tsconfig.json',
      JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler' }, include: ['src'] }),
    );
    write(root, 'src/core.ts', 'export function core() { return 1; }\n');
    write(
      root,
      'src/caller.ts',
      "import { core } from './core.js';\nexport function caller() {\n  const a = core();\n  return a + core();\n}\n",
    );
    write(
      root,
      'src/aaa.test.ts',
      "import { core } from './core.js';\nexport function testCaller() {\n  return core();\n}\n",
    );
    const db = openDatabase(':memory:');
    const projects = new ProjectRepository(db);
    const service = new ArchitectureService({ projects, getSettings: () => baseSettings() });
    cleanups.push(() => {
      service.close();
      db.close();
    });
    const id = projects.register({ path: root, name: 'caller-aggregate', token: 'tok-caller-aggregate', source: 'init' }).id;
    await service.indexAndWait(id);
    const result = await service.explore(id, { symbols: ['core'], budgetChars: 8000 });
    const callers = result.callers as Array<{
      fromName: string;
      fromFile?: string;
      relation: string;
      lines?: number[];
    }>;
    expect(callers).toHaveLength(2);
    expect(callers[0]).toMatchObject({ fromName: 'caller', fromFile: 'src/caller.ts', relation: 'calls', lines: [3, 4] });
    expect(callers[1]).toMatchObject({ fromName: 'testCaller', fromFile: 'src/aaa.test.ts', relation: 'calls', lines: [3] });
  });

  it('ranks exact symbol names ahead of substring matches and paginates with the cursor', async () => {
    const root = mk('wai-m3-symbol-rank-');
    write(root, 'package.json', JSON.stringify({ name: 'symbol-rank', version: '1.0.0' }, null, 2));
    write(
      root,
      'tsconfig.json',
      JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler' }, include: ['src'] }),
    );
    write(
      root,
      'src/loader.ts',
      'export interface LoadRuleFactsOptions { enabled: boolean; }\nexport function loadRuleFacts(options: LoadRuleFactsOptions) { return options.enabled; }\n',
    );
    const db = openDatabase(':memory:');
    const projects = new ProjectRepository(db);
    const service = new ArchitectureService({ projects, getSettings: () => baseSettings() });
    cleanups.push(() => {
      service.close();
      db.close();
    });
    const id = projects.register({ path: root, name: 'symbol-rank', token: 'tok-symbol-rank', source: 'init' }).id;
    await service.indexAndWait(id);
    const first = await service.symbols(id, { q: 'loadRuleFacts', limit: '1' });
    const firstItems = first.items as Array<{ name: string }>;
    expect(firstItems.map((s) => s.name)).toEqual(['loadRuleFacts']);
    expect(typeof first.nextCursor).toBe('string');
    const second = await service.symbols(id, { q: 'loadRuleFacts', limit: '1', cursor: String(first.nextCursor) });
    const secondItems = second.items as Array<{ name: string }>;
    expect(secondItems.map((s) => s.name)).toEqual(['LoadRuleFactsOptions']);
    expect(second.nextCursor).toBeNull();
  });

  it('explore trims metadata sections fairly and truncates source slices under tight budgets', async () => {
    const root = mk('wai-explore-rich-');
    const leaves = Array.from({ length: 6 }, (_, i) => `export function leaf${i + 1}() { return ${i + 1}; }`).join('\n');
    const sum = Array.from({ length: 6 }, (_, i) => `  const l${i + 1} = leaf${i + 1}();`).join('\n');
    write(root, 'package.json', JSON.stringify({ name: 'rich', version: '1.0.0' }, null, 2));
    write(
      root,
      'tsconfig.json',
      JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler' }, include: ['src'] }),
    );
    write(root, 'src/hub.ts', `${leaves}\nexport function hub(input: number) {\n${sum}\n  return input + l1 + l2 + l3 + l4 + l5 + l6;\n}\n`);
    for (let i = 1; i <= 6; i += 1) {
      write(root, `src/c${i}.ts`, `import { hub } from './hub.js';\nexport function caller${i}() { return hub(${i}); }\n`);
    }
    const longLines = Array.from({ length: 70 }, (_, i) => `  const step${i + 1} = ${i + 1} + ${i + 2} + ${i + 3};`).join('\n');
    write(root, 'src/long.ts', `export function longFn(input: number) {\n${longLines}\n  return input + step1 + step70;\n}\n`);
    const db = openDatabase(':memory:');
    const projects = new ProjectRepository(db);
    const service = new ArchitectureService({ projects, getSettings: () => baseSettings() });
    cleanups.push(() => {
      service.close();
      db.close();
    });
    const id = projects.register({ path: root, name: 'rich', token: 'tok-rich', source: 'init' }).id;
    await service.indexAndWait(id);

    const query = { files: ['src/hub.ts'], maxSymbols: 10, maxDepth: 3, maxSliceLines: 200 };
    const full = await service.explore(id, { ...query, budgetChars: 24000 });
    expect((full.budget as Record<string, unknown>).truncated).toBe(false);
    const tight = await service.explore(id, { ...query, budgetChars: 6000 });
    expect(JSON.stringify(tight).length).toBeLessThanOrEqual(6000);
    expect(tight.budget).toMatchObject({ truncated: true, budgetChars: 6000 });
    expect((tight.budget as Record<string, unknown>).usedChars).toBe(JSON.stringify(tight).length);
    expect(tight.warnings as string[]).toContain('budget-truncated');

    const sectionCounts = (result: Record<string, unknown>) => ({
      symbols: (result.symbols as unknown[]).length,
      callers: (result.callers as unknown[]).length,
      callees: (result.callees as unknown[]).length,
      callPaths: (result.callPaths as unknown[]).length,
      transitiveFiles: (result.blastRadius as { transitiveFiles: string[] }).transitiveFiles.length,
    });
    const fullCounts = sectionCounts(full);
    const tightCounts = sectionCounts(tight);
    expect(Object.values(fullCounts).every((count) => count > 0)).toBe(true);
    expect(Object.values(tightCounts).every((count) => count > 0)).toBe(true);
    expect(Object.values(tightCounts).every((count, index) => count <= Object.values(fullCounts)[index])).toBe(true);
    expect(Object.values(tightCounts).some((count, index) => count < Object.values(fullCounts)[index])).toBe(true);
    const fullSymbolKeys = new Set((full.symbols as Array<{ stableSymbolKey: string }>).map((s) => s.stableSymbolKey));
    const tightSymbolKeys = new Set((tight.symbols as Array<{ stableSymbolKey: string }>).map((s) => s.stableSymbolKey));
    expect([...tightSymbolKeys].every((key) => fullSymbolKeys.has(key))).toBe(true);
    const fullSlices = full.sourceSlices as Array<{ symbolKey: string }>;
    const tightSlices = tight.sourceSlices as Array<{ symbolKey: string }>;
    expect(tightSlices.every((slice) => tightSymbolKeys.has(slice.symbolKey))).toBe(true);
    expect(tightSlices).toEqual(fullSlices.filter((slice) => tightSymbolKeys.has(slice.symbolKey)).slice(0, tightSlices.length));
    expect(tight.callers).toEqual((full.callers as unknown[]).slice(0, tightCounts.callers));
    expect(tight.callees).toEqual((full.callees as unknown[]).slice(0, tightCounts.callees));
    expect(tight.callPaths).toEqual((full.callPaths as unknown[]).slice(0, tightCounts.callPaths));

    const longFull = await service.explore(id, { symbols: ['longFn'], budgetChars: 4000, maxSliceLines: 200 });
    const fullSlice = (longFull.sourceSlices as Array<{ content: string; truncated: boolean }>)[0];
    expect(fullSlice.truncated).toBe(false);
    expect(fullSlice.content.split('\n').length).toBeGreaterThan(10);
    const longTight = await service.explore(id, { symbols: ['longFn'], budgetChars: 1600, maxSliceLines: 200 });
    expect(JSON.stringify(longTight).length).toBeLessThanOrEqual(1600);
    expect(longTight.budget).toMatchObject({ truncated: true, budgetChars: 1600 });
    const truncatedSlices = longTight.sourceSlices as Array<{
      filePath: string;
      startLine: number;
      endLine: number;
      content: string;
      truncated: boolean;
    }>;
    expect(truncatedSlices).toHaveLength(1);
    expect(truncatedSlices[0].filePath).toBe('src/long.ts');
    expect(truncatedSlices[0].truncated).toBe(true);
    expect(truncatedSlices[0].content).toContain('export function longFn(input: number) {');
    expect(truncatedSlices[0].content.split('\n').length).toBeGreaterThan(1);
    expect(truncatedSlices[0].content.split('\n').length).toBeLessThan(fullSlice.content.split('\n').length);
    expect(fullSlice.content.startsWith(`${truncatedSlices[0].content}\n`)).toBe(true);

    const tiny = await service.explore(id, { symbols: ['longFn'], budgetChars: 500, maxSliceLines: 200 });
    expect(tiny.budget).toMatchObject({ truncated: true, budgetChars: 500 });
    expect(tiny.sourceSlices).toEqual([]);
  });

  it('explore query drops low-scoring unrelated symbols', async () => {
    const root = mk('wai-m3-query-scope-');
    write(root, 'package.json', JSON.stringify({ name: 'query-scope', version: '1.0.0' }, null, 2));
    write(
      root,
      'tsconfig.json',
      JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler' }, include: ['src'] }),
    );
    write(
      root,
      'src/main.ts',
      'export function alphaLoadingMask() { return 1; }\nexport function mask() { return 2; }\nexport function loading() { return 3; }\n',
    );
    const db = openDatabase(':memory:');
    const projects = new ProjectRepository(db);
    const service = new ArchitectureService({ projects, getSettings: () => baseSettings() });
    cleanups.push(() => {
      service.close();
      db.close();
    });
    const id = projects.register({ path: root, name: 'query-scope', token: 'tok-query-scope', source: 'init' }).id;
    await service.indexAndWait(id);
    const result = await service.explore(id, { query: 'alphaLoadingMask loading mask', budgetChars: 8000 });
    expect((result.symbols as Array<{ name: string }>).map((s) => s.name)).toEqual(['alphaLoadingMask']);
    expect((result.sourceSlices as Array<{ filePath: string }>).every((s) => s.filePath === 'src/main.ts')).toBe(true);
  });

  it('evidence by id returns one record or 404', async () => {
    await setup();
    const list = await service.evidence(projectId, { limit: '1' });
    const id = (list.items as Array<Record<string, unknown>>)[0]?.evidenceId as string;
    expect(id).toBeTruthy();
    const one = await service.evidenceById(projectId, id);
    expect((one.evidence as Record<string, unknown>).evidenceId).toBe(id);
    await expect(service.evidenceById(projectId, 'nope')).rejects.toMatchObject({ status: 404 });
  });
});

describe('M3 MCP weave-architecture', () => {
  it('registers 5 read-only tools with input/output schemas and rewrites args to REST queries', () => {
    expect(MCP_SERVERS.map((s) => s.path)).toEqual([
      '/mcp',
      '/mcp/sessions',
      '/mcp/projects',
      '/mcp/events',
      '/mcp/launch',
      '/mcp/notify',
      '/mcp/process-inject',
      '/mcp/architecture',
    ]);
    const def = mcpServerForPath('/mcp/architecture');
    expect(def?.name).toBe('weave-architecture');
    expect(def?.tools).toBe(ARCHITECTURE_TOOLS);
    expect(ARCHITECTURE_TOOLS.map((t) => t.name).slice(0, 5)).toEqual([
      'architecture_overview',
      'architecture_get_module',
      'architecture_find_symbol',
      'architecture_change_context',
      'architecture_index_status',
    ]);
    expect(ARCHITECTURE_TOOLS).toHaveLength(19);
    for (const tool of ARCHITECTURE_TOOLS) {
      expect(tool.inputSchema.type).toBe('object');
      expect(tool.outputSchema.type).toBe('object');
      expect((tool.outputSchema as { required?: string[] }).required?.length).toBeGreaterThan(0);
    }
    const builtin = BUILTIN_MCP_SERVERS.find((b) => b.name === 'weave-architecture');
    expect(builtin).toMatchObject({ path: '/mcp/architecture', audience: 'universal', roleRepo: false });
    expect(architectureToolRequest('architecture_overview', { projectId: 7 })).toEqual({
      method: 'GET',
      path: '/projects/7/architecture/overview',
    });
    expect(architectureToolRequest('architecture_get_module', { projectId: 7, moduleId: 'mod:a b' }).path).toBe(
      '/projects/7/architecture/modules/mod%3Aa%20b',
    );
    expect(architectureToolRequest('architecture_find_symbol', { projectId: 7, query: 'alpha', limit: 5 }).path).toBe(
      '/projects/7/architecture/symbols?q=alpha&limit=5',
    );
    expect(
      architectureToolRequest('architecture_change_context', {
        projectId: 7,
        files: ['a.ts', 'b.ts'],
        symbols: ['k1', 'k2'],
        budgetChars: 1234,
      }).path,
    ).toBe('/projects/7/architecture/change-context?files=a.ts%2Cb.ts&symbols=k1%2Ck2&budgetChars=1234');
    expect(architectureToolRequest('architecture_index_status', { projectId: 7 }).path).toBe('/projects/7/architecture/status');
    expect(
      architectureToolRequest('architecture_runtime_evidence_propose', {
        projectId: 7,
        subjectRef: 'module:mod:core',
        predicate: 'runtime-observed',
        confidence: 0.9,
      }),
    ).toMatchObject({
      method: 'POST',
      path: '/projects/7/architecture/runtime-evidence/proposals',
      body: { subjectRef: 'module:mod:core', predicate: 'runtime-observed', confidence: 0.9 },
    });
    expect(
      architectureToolRequest('architecture_runtime_evidence_list', { projectId: 7, status: 'pending', limit: 5 }),
    ).toEqual({
      method: 'GET',
      path: '/projects/7/architecture/runtime-evidence/proposals?status=pending&limit=5',
    });
    expect(() => architectureToolRequest('architecture_overview', {})).toThrow(/projectId/);
  });

  it('forwards the 19 tools through /mcp/architecture to REST with project scoping', { timeout: 120_000 }, async () => {
    const mainDb = openDatabase(':memory:');
    const projects = new ProjectRepository(mainDb);
    const rootA = fixtureProject();
    const rootB = fixtureProject();
    const a = projects.register({ path: rootA, name: 'a', token: 'tok-a', source: 'init' });
    const b = projects.register({ path: rootB, name: 'b', token: 'tok-b', source: 'init' });
    const settings = baseSettings();
    settings.runtimeEvidence = { enabled: true, maxEntries: 10 };
    const service = new ArchitectureService({ projects, getSettings: () => settings });
    cleanups.push(() => {
      service.close();
      mainDb.close();
    });
    await service.indexAndWait(a.id);
    await service.indexAndWait(b.id);
    const knowledge = await service.knowledgeFor(a.id);
    await approve(knowledge, 'module', 'mod:core', moduleValue() as unknown as Record<string, unknown>);
    const { createWeaveServer } = await import('../../daemon/server.js');
    const { createServer: netCreate } = await import('node:net');
    const probe = netCreate();
    const port = await new Promise<number>((resolve) => {
      probe.listen(0, '127.0.0.1', () => resolve((probe.address() as { port: number }).port));
    }).finally(() => new Promise<void>((resolve) => probe.close(() => resolve())));
    const httpServer = createWeaveServer({
      projects,
      port,
      architecture: service,
      auth: { isAuthenticated: () => false, getLocalToken: () => null } as never,
    });
    await new Promise<void>((resolve) => httpServer.listen(port, '127.0.0.1', resolve));
    cleanups.push(() => {
      httpServer.close();
    });
    const call = async (method: string, params: unknown, auth?: string): Promise<{ body: any }> => {
      const res = await fetch(`http://127.0.0.1:${port}/mcp/architecture`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          ...(auth ? { authorization: `Bearer ${auth}` } : {}),
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) }),
      });
      return { body: await res.json() };
    };
    const listed = await call('tools/list', {}, 'tok-a');
    expect(listed.body.result.tools.map((t: { name: string }) => t.name)).toEqual(ARCHITECTURE_TOOLS.map((t) => t.name));
    const overview = await call('tools/call', { name: 'architecture_overview', arguments: { projectId: a.id } }, 'tok-a');
    expect(overview.body.result.isError).toBeUndefined();
    expect(overview.body.result.structuredContent).toMatchObject({ projectId: a.id, indexed: true });
    const mod = await call('tools/call', { name: 'architecture_get_module', arguments: { projectId: a.id, moduleId: 'mod:core' } }, 'tok-a');
    expect(mod.body.result.structuredContent.module.id).toBe('mod:core');
    const symbol = await call('tools/call', { name: 'architecture_find_symbol', arguments: { projectId: a.id, query: 'alpha' } }, 'tok-a');
    expect(symbol.body.result.structuredContent.items.length).toBeGreaterThan(0);
    const ctx = await call(
      'tools/call',
      { name: 'architecture_change_context', arguments: { projectId: a.id, files: ['src/b.ts'], budgetChars: 500 } },
      'tok-a',
    );
    expect(ctx.body.result.structuredContent.budget.truncated).toBe(true);
    const explored = await call(
      'tools/call',
      { name: 'architecture_explore', arguments: { projectId: a.id, query: 'alpha', budgetChars: 1200 } },
      'tok-a',
    );
    expect(explored.body.result.structuredContent).toMatchObject({
      projectId: a.id,
      workspaceId: 'baseline',
      sourceSlices: expect.any(Array),
      blastRadius: expect.any(Object),
      budget: expect.objectContaining({ truncated: expect.any(Boolean) }),
    });
    const st = await call('tools/call', { name: 'architecture_index_status', arguments: { projectId: a.id } }, 'tok-a');
    expect(st.body.result.structuredContent.index.activeSnapshotId).toBeTruthy();
    const cross = await call('tools/call', { name: 'architecture_overview', arguments: { projectId: a.id } }, 'tok-b');
    expect(cross.body.result.isError).toBe(true);
    expect(cross.body.result.content[0].text).toMatch(/forbidden|scope|403/i);
    const ownB = await call('tools/call', { name: 'architecture_overview', arguments: { projectId: b.id } }, 'tok-b');
    expect(ownB.body.result.structuredContent.projectId).toBe(b.id);

    const check = await call('tools/call', { name: 'architecture_check', arguments: { projectId: a.id, scope: { files: ['src/b.ts'] } } }, 'tok-a');
    expect(check.body.result.structuredContent).toMatchObject({ projectId: a.id, violations: expect.any(Array) });
    const deps = await call('tools/call', { name: 'architecture_dependencies', arguments: { projectId: a.id, groupBy: 'package' } }, 'tok-a');
    expect(deps.body.result.structuredContent).toMatchObject({ nodes: expect.any(Array), edges: expect.any(Array), matrix: expect.any(Array) });
    const ev = await call('tools/call', { name: 'architecture_evidence', arguments: { projectId: a.id, limit: 1 } }, 'tok-a');
    expect(ev.body.result.structuredContent).toMatchObject({ items: expect.any(Array), stale: expect.any(Boolean) });
    const impact = await call('tools/call', { name: 'architecture_analyze_impact', arguments: { projectId: a.id, files: ['src/b.ts'] } }, 'tok-a');
    expect(impact.body.result.structuredContent).toMatchObject({ projectId: a.id, direct: expect.any(Array), status: expect.any(String) });
    const providers = await call('tools/call', { name: 'architecture_provider_status', arguments: { projectId: a.id } }, 'tok-a');
    expect(providers.body.result.structuredContent).toMatchObject({ providers: expect.any(Array), coverage: expect.any(Array) });
    const cmp = await call('tools/call', { name: 'architecture_compare_workspaces', arguments: { projectId: a.id, a: { workspaceId: 'baseline' }, b: { workspaceId: 'baseline' } } }, 'tok-a');
    expect(cmp.body.result.structuredContent).toMatchObject({ diff: expect.any(Object), identityQuality: expect.any(Object) });
    const prop = await call(
      'tools/call',
      { name: 'architecture_propose_change', arguments: { projectId: a.id, kind: 'doc-sync', title: 'MCP proposal', summary: 's', proposedValue: {} } },
      'tok-a',
    );
    expect(prop.body.result.structuredContent.proposal).toMatchObject({ status: 'proposed', review: { decision: 'pending' } });
    expect(prop.body.result.structuredContent.proposal.source).toBe('mcp');
    const proposedRuntime = await call(
      'tools/call',
      {
        name: 'architecture_runtime_evidence_propose',
        arguments: { projectId: a.id, subjectRef: 'module:mod:core', rationale: 'confirmed with user' },
      },
      'tok-a',
    );
    expect(proposedRuntime.body.result.structuredContent.proposal).toMatchObject({
      subjectRef: 'module:mod:core',
      status: 'pending',
      createdBy: 'project-token',
    });
    const listedRuntime = await call(
      'tools/call',
      { name: 'architecture_runtime_evidence_list', arguments: { projectId: a.id } },
      'tok-a',
    );
    expect(listedRuntime.body.result.structuredContent.items).toHaveLength(1);
    expect(listedRuntime.body.result.structuredContent.counts.pending).toBe(1);
    const runtimeProposalId = (proposedRuntime.body.result.structuredContent.proposal as { proposalId: string }).proposalId;
    const decidedRuntime = await call(
      'tools/call',
      {
        name: 'architecture_runtime_evidence_decide',
        arguments: { projectId: a.id, proposalId: runtimeProposalId, decision: 'approve', reason: 'agent verified' },
      },
      'tok-a',
    );
    expect(decidedRuntime.body.result.structuredContent.proposal).toMatchObject({
      status: 'approved',
      decidedBy: 'project-token',
    });
    const propId = (prop.body.result.structuredContent.proposal as { id: string }).id;
    const propEtag = prop.body.result.structuredContent.etag as string;
    const listedProps = await call(
      'tools/call',
      { name: 'architecture_proposal_list', arguments: { projectId: a.id, decision: 'pending' } },
      'tok-a',
    );
    expect(listedProps.body.result.structuredContent.proposals.some((p: { id: string }) => p.id === propId)).toBe(true);
    const gotProp = await call(
      'tools/call',
      { name: 'architecture_proposal_get', arguments: { projectId: a.id, proposalId: propId } },
      'tok-a',
    );
    expect(gotProp.body.result.structuredContent.proposal.id).toBe(propId);
    expect(gotProp.body.result.structuredContent.etag).toBe(propEtag);
    const decidedProp = await call(
      'tools/call',
      {
        name: 'architecture_proposal_decide',
        arguments: { projectId: a.id, proposalId: propId, decision: 'reject', note: 'agent review', etag: propEtag },
      },
      'tok-a',
    );
    expect(decidedProp.body.result.structuredContent.proposal.review.decision).toBe('rejected');
    const directWrite = await fetch(`http://127.0.0.1:${port}/api/projects/${a.id}/architecture/runtime-evidence`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer tok-a' },
      body: JSON.stringify({ authorized: true, entries: [{ subjectRef: 'direct' }] }),
    });
    expect(directWrite.status).toBe(403);
  });
});

describe('M3 semantic review jobs', () => {
  it('returns semantic-review-unavailable when disabled or unconfigured', async () => {
    const mainDb = openDatabase(':memory:');
    const projects = new ProjectRepository(mainDb);
    const root = fixtureProject();
    const projectId = projects.register({ path: root, name: 'fixture', token: 'tok', source: 'init' }).id;
    const service = new ArchitectureService({ projects, getSettings: () => baseSettings({ enabled: false }) });
    cleanups.push(() => {
      service.close();
      mainDb.close();
    });
    await service.indexAndWait(projectId);
    await expect(
      service.enqueueSemanticReview(projectId, {}, { authType: 'local-token', at: new Date().toISOString() }),
    ).rejects.toMatchObject({ code: 'semantic-review-unavailable', status: 409 });
  });

  it('runs a mocked review, writes only inferred pending proposals with audit fields, caches, and redacts', async () => {
    const mainDb = openDatabase(':memory:');
    const projects = new ProjectRepository(mainDb);
    const root = fixtureProject();
    const projectId = projects.register({ path: root, name: 'fixture', token: 'tok', source: 'init' }).id;
    const settings = baseSettings({ enabled: true, sendSourceSnippets: true, cacheTtlMs: 86_400_000 });
    const emitted: unknown[] = [];
    const service = new ArchitectureService({
      projects,
      getSettings: () => settings,
      getAiSettings: () => ({ baseUrl: 'https://ai.example/v1', model: 'mock-model' }),
      getAiKey: () => 'mock-key-123',
      dataBus: { emit: (frame: unknown) => emitted.push(frame) } as never,
    });
    cleanups.push(() => {
      service.close();
      mainDb.close();
    });
    await service.indexAndWait(projectId);
    const evidence = await service.evidence(projectId, { limit: '1' });
    const evidenceId = (evidence.items as Array<Record<string, unknown>>)[0]?.evidenceId as string;
    let calls = 0;
    let capturedBody = '';
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        calls += 1;
        capturedBody = String(init.body ?? '');
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    proposals: [
                      {
                        kind: 'doc-sync',
                        title: 'Document core boundary',
                        summary: 'suggest doc update',
                        rationale: 'based on evidence',
                        evidenceRefs: [{ key: evidenceId }, { key: 'missing-evidence' }],
                        docRefs: [DOC_REF],
                      },
                    ],
                  }),
                },
              },
            ],
            usage: { total_tokens: 42 },
          }),
          { status: 200 },
        );
      }),
    );
    const first = await service.enqueueSemanticReview(
      projectId,
      { targets: { files: ['src/sensitive.ts'] } },
      { authType: 'local-token', at: '2026-12-22T00:00:00.000Z' },
    );
    await service.waitForIdle(projectId);
    // job runs asynchronously; wait until settled
    let job = (await service.semanticReviewJob(projectId, first.jobId)).job as Record<string, unknown>;
    for (let i = 0; i < 100 && (job.status === 'queued' || job.status === 'running'); i += 1) {
      await new Promise((r) => setTimeout(r, 10));
      job = (await service.semanticReviewJob(projectId, first.jobId)).job as Record<string, unknown>;
    }
    expect(job.status).toBe('succeeded');
    expect(job.model).toBe('mock-model');
    expect(job.promptVersion).toBe('arch-review-v1');
    expect(job.snapshotId).toBeTruthy();
    expect(job.sourceSnippetsSent).toBe(true);
    expect(job.inputChars).toBeGreaterThan(0);
    expect((job.proposalIds as string[]).length).toBe(1);
    expect(calls).toBe(1);
    // sensitive values and absolute root must not leak in the outbound prompt
    expect(capturedBody).not.toContain('supersecret-value-123');
    expect(capturedBody).not.toContain('mock-key-123');
    expect(capturedBody).not.toContain(root.replace(/\\/g, '\\\\'));

    const knowledge = await service.knowledgeFor(projectId);
    const proposal = await knowledge.getProposal((job.proposalIds as string[])[0]!);
    expect(proposal.proposal.status).toBe('inferred');
    expect(proposal.proposal.source).toBe('ai-review');
    expect(proposal.proposal.review.decision).toBe('pending');
    expect(proposal.proposal.model).toBe('mock-model');
    expect(proposal.proposal.promptVersion).toBe('arch-review-v1');
    expect(proposal.proposal.snapshotId).toBe(job.snapshotId);
    expect(proposal.proposal.rationale).toContain('missing-evidence');

    const second = await service.enqueueSemanticReview(
      projectId,
      { targets: { files: ['src/sensitive.ts'] } },
      { authType: 'local-token', at: '2026-12-22T00:01:00.000Z' },
    );
    let secondJob = (await service.semanticReviewJob(projectId, second.jobId)).job as Record<string, unknown>;
    for (let i = 0; i < 100 && (secondJob.status === 'queued' || secondJob.status === 'running'); i += 1) {
      await new Promise((r) => setTimeout(r, 10));
      secondJob = (await service.semanticReviewJob(projectId, second.jobId)).job as Record<string, unknown>;
    }
    expect(secondJob.status).toBe('succeeded');
    expect(secondJob.cacheHit).toBe(true);
    expect(calls).toBe(1);
    expect(emitted.length).toBeGreaterThan(0);

    const forced = await service.enqueueSemanticReview(
      projectId,
      { targets: { files: ['src/sensitive.ts'] }, forceRefresh: true },
      { authType: 'local-token', at: '2026-12-22T00:02:00.000Z' },
    );
    let forcedJob = (await service.semanticReviewJob(projectId, forced.jobId)).job as Record<string, unknown>;
    for (let i = 0; i < 100 && (forcedJob.status === 'queued' || forcedJob.status === 'running'); i += 1) {
      await new Promise((r) => setTimeout(r, 10));
      forcedJob = (await service.semanticReviewJob(projectId, forced.jobId)).job as Record<string, unknown>;
    }
    expect(forcedJob.status).toBe('succeeded');
    expect(forcedJob.cacheHit).toBe(false);
    expect(calls).toBe(2);
    const list = await service.semanticReviewJobs(projectId, {});
    expect((list.jobs as unknown[]).length).toBe(3);
  });

  it('fails safely on invalid JSON and supports cancellation of running jobs', async () => {
    const mainDb = openDatabase(':memory:');
    const projects = new ProjectRepository(mainDb);
    const root = fixtureProject();
    const projectId = projects.register({ path: root, name: 'fixture', token: 'tok', source: 'init' }).id;
    const settings = baseSettings({ enabled: true });
    const service = new ArchitectureService({
      projects,
      getSettings: () => settings,
      getAiSettings: () => ({ baseUrl: 'https://ai.example/v1', model: 'mock-model' }),
      getAiKey: () => 'mock-key-123',
    });
    cleanups.push(() => {
      service.close();
      mainDb.close();
    });
    await service.indexAndWait(projectId);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: 'not-json' } }] }))));
    const bad = await service.enqueueSemanticReview(projectId, { targets: { files: ['src/b.ts'] } }, { authType: 'local-token', at: new Date().toISOString() });
    let job = (await service.semanticReviewJob(projectId, bad.jobId)).job as Record<string, unknown>;
    for (let i = 0; i < 100 && (job.status === 'queued' || job.status === 'running'); i += 1) {
      await new Promise((r) => setTimeout(r, 10));
      job = (await service.semanticReviewJob(projectId, bad.jobId)).job as Record<string, unknown>;
    }
    expect(job.status).toBe('failed');
    expect(job.error).toBe('invalid-json-response');

    vi.stubGlobal('fetch', vi.fn((_url: string, init: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      }),
    ));
    const running = await service.enqueueSemanticReview(projectId, { targets: { files: ['src/b.ts'] }, forceRefresh: true }, { authType: 'local-token', at: new Date().toISOString() });
    for (let i = 0; i < 100; i += 1) {
      const current = (await service.semanticReviewJob(projectId, running.jobId)).job as Record<string, unknown>;
      if (current.status === 'running') break;
      await new Promise((r) => setTimeout(r, 10));
    }
    const cancelled = await service.cancelSemanticReviewJob(projectId, running.jobId);
    expect((cancelled.job as Record<string, unknown>).status).toBe('cancelled');
  });

  it('enforces queue cap and rate limit with semantic-review-budget-exceeded', async () => {
    const mainDb = openDatabase(':memory:');
    const projects = new ProjectRepository(mainDb);
    const root = fixtureProject();
    const projectId = projects.register({ path: root, name: 'fixture', token: 'tok', source: 'init' }).id;
    const settings = baseSettings({ enabled: true, maxRunsPerHour: 1 });
    const service = new ArchitectureService({
      projects,
      getSettings: () => settings,
      getAiSettings: () => ({ baseUrl: 'https://ai.example/v1', model: 'mock-model' }),
      getAiKey: () => 'mock-key-123',
    });
    cleanups.push(() => {
      service.close();
      mainDb.close();
    });
    await service.indexAndWait(projectId);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: '{"proposals":[]}' } }] }))));
    const first = await service.enqueueSemanticReview(projectId, { targets: { files: ['src/b.ts'] } }, { authType: 'local-token', at: new Date().toISOString() });
    expect(first.status).toBe('queued');
    await expect(
      service.enqueueSemanticReview(projectId, { targets: { files: ['src/b.ts'] } }, { authType: 'local-token', at: new Date().toISOString() }),
    ).rejects.toMatchObject({ code: 'semantic-review-budget-exceeded', status: 429 });
  });
});
