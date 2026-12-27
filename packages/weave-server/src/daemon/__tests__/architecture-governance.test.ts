import { describe, it, expect, afterEach } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ArchitectureRule, DocRef } from '@weavecode/core';
import { KnowledgeService } from '../architecture/knowledge/knowledge-service.js';
import { checkDocRef } from '../architecture/knowledge/doc-refs.js';
import { YamlStore } from '../architecture/knowledge/yaml-store.js';
import { ArchitectureError } from '../architecture/service-errors.js';
import { exceptionMatches, isExceptionActive } from '../architecture/rules/exceptions.js';
import { runArchitectureCheck } from '../architecture/rules/engine.js';
import { SEED_ARCHITECTURE_RULES } from '../architecture/rules/rules-seed.js';
import { buildArchitectureSnapshot } from '../architecture/index/pipeline.js';
import { openArchitectureDatabase } from '../architecture/persistence/database.js';
import { TS_PROVIDER_SETTINGS } from './provider-fixture.js';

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
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

const DOC_REF: DocRef = { file: 'CLAUDE.md', section: '## Architecture', quote: '依赖硬约束' };

function baseRule(overrides: Partial<ArchitectureRule> = {}): ArchitectureRule {
  return {
    schemaVersion: 1,
    id: 'test.rule',
    name: 'test rule',
    description: 'test',
    severity: 'error',
    enforcement: 'mandatory',
    minimumEvidenceLevel: 'syntax',
    mode: 'deterministic',
    status: 'proposed',
    scope: ['src/**'],
    condition: { kind: 'import-boundary', importers: ['src/**'], forbiddenTargets: ['forbidden-pkg'] },
    docRefs: [DOC_REF],
    revision: 1,
    createdAt: '2026-12-22T00:00:00.000Z',
    updatedAt: '2026-12-22T00:00:00.000Z',
    ...overrides,
  };
}

function fixtureProject(): string {
  const root = mk('wai-gov-');
  write(root, 'CLAUDE.md', '# x\n\n## Architecture\n\n- **依赖硬约束**：core 不得引入其他包。\n- **SSE 单通道**：只能有一个 EventSource。\n');
  write(root, 'docs/ARCHITECTURE.md', '# 总览\n\n## 一、包结构与依赖\n\n内容。\n');
  write(root, 'docs/DETAIL.md', '# 细节\n\n## §26 harness 抽象纪律\n\n内容。\n');
  write(root, '.claude/skills/weave-repo-architecture-review/SKILL.md', '# skill\n\n### 2.1 harness 抽象与 API 上下文契约（§26）\n\n内容。\n');
  return root;
}

async function approveRule(service: KnowledgeService, rule: ArchitectureRule): Promise<void> {
  const created = await service.createProposal({
    kind: 'rule',
    title: rule.name,
    summary: rule.description,
    targetRef: `rule:${rule.id}`,
    proposedValue: rule as unknown as Record<string, unknown>,
    rationale: 'test',
    docRefs: rule.docRefs,
    source: 'human',
  });
  await service.decideProposal(created.proposal.id, {
    decision: 'accept',
    etag: created.etag,
    actor: { authType: 'local-token' },
  });
}

describe('knowledge YAML store and doc refs', () => {
  it('validates docRefs by section/quote/§ heading and rejects escapes', () => {
    const root = fixtureProject();
    expect(checkDocRef(root, DOC_REF)).toMatchObject({ ok: true, line: 5 });
    expect(checkDocRef(root, { file: 'docs/ARCHITECTURE.md', section: '## 一、包结构与依赖' })).toMatchObject({ ok: true });
    expect(checkDocRef(root, { file: 'docs/DETAIL.md', section: '§26' })).toMatchObject({ ok: true });
    expect(checkDocRef(root, { file: 'CLAUDE.md', section: '## Architecture', quote: '不存在' })).toMatchObject({
      ok: false,
      reason: 'quote-missing',
    });
    expect(checkDocRef(root, { file: '../outside.md', section: 'x' })).toMatchObject({ ok: false, reason: 'path-escaped' });
    expect(checkDocRef(root, { file: 'missing.md', section: 'x' })).toMatchObject({ ok: false, reason: 'file-missing' });
  });

  it('writes atomically with CAS and refuses to overwrite corrupt YAML', async () => {
    const root = fixtureProject();
    const store = new YamlStore(root);
    const service = new KnowledgeService(root, 1);
    const file = store.idPath('modules', 'mod:one');
    const first = store.writeYamlAtomic(
      file,
      { schemaVersion: 1, modules: [{ schemaVersion: 1, id: 'mod:one', name: 'M', description: '', responsibility: [], includedPaths: ['src/**'], allowedDependencies: [], forbiddenDependencies: [], status: 'approved', evidenceRefs: [], docRefs: [DOC_REF], decisionRefs: [], revision: 1, createdAt: 't', updatedAt: 't' }] },
      { expectedEtag: null },
    );
    expect(() =>
      store.writeYamlAtomic(file, { schemaVersion: 1, modules: [] }, { expectedEtag: 'wrong' }),
    ).toThrowError(/yaml-revision-conflict|etag/);
    expect(() => store.writeYamlAtomic(file, { schemaVersion: 1, modules: [] }, { expectedEtag: first.etag })).not.toThrow();

    write(root, '.weave/architecture/rules/broken.yaml', 'rules: [\n  - id: x\n');
    const raw = readFileSync(path.join(root, '.weave/architecture/rules/broken.yaml'), 'utf-8');
    expect(() => store.readYamlFile(path.join(root, '.weave/architecture/rules/broken.yaml'))).toThrowError(/missed comma|yaml-invalid/i);
    const rules = await service.listRules();
    expect(rules.errors.length).toBeGreaterThan(0);
    expect(readFileSync(path.join(root, '.weave/architecture/rules/broken.yaml'), 'utf-8')).toBe(raw);
  });
});

describe('knowledge service proposal and exception state machine', () => {
  it('creates proposals with server-forced status, edits pending with CAS, and enforces approval gates', async () => {
    const root = fixtureProject();
    const service = new KnowledgeService(root, 7);
    const human = await service.createProposal({
      kind: 'rule',
      title: 'R',
      summary: 'S',
      proposedValue: baseRule(),
      rationale: 'why',
      docRefs: [DOC_REF],
      source: 'human',
    });
    expect(human.proposal.status).toBe('proposed');
    expect(human.proposal.review.decision).toBe('pending');

    const ai = await service.createProposal({
      kind: 'doc-sync',
      title: 'AI',
      summary: 'S',
      proposedValue: {},
      rationale: 'why',
      docRefs: [DOC_REF],
      source: 'ai-review',
      model: 'm',
      promptVersion: 'p',
      snapshotId: 's',
    });
    expect(ai.proposal.status).toBe('inferred');
    await expect(
      service.createProposal({ kind: 'rule', title: 'x', summary: '', proposedValue: {}, rationale: '', source: 'ai-review' }),
    ).rejects.toThrow(/model|promptVersion|snapshotId/);

    await expect(
      service.updateProposal(human.proposal.id, { title: 'T2', etag: 'bad' }),
    ).rejects.toMatchObject({ code: 'yaml-revision-conflict', status: 409 });
    const updated = await service.updateProposal(human.proposal.id, { title: 'T2', etag: human.etag });
    expect(updated.proposal.title).toBe('T2');
    expect(updated.proposal.revision).toBe(2);

    const accepted = await service.decideProposal(human.proposal.id, {
      decision: 'accept',
      etag: updated.etag,
      actor: { authType: 'project-token' },
    });
    expect(accepted.proposal.status).toBe('approved');
    expect(accepted.proposal.review.decision).toBe('accepted');
    expect(accepted.writtenFiles?.length).toBe(1);
    expect(existsSync(path.join(root, accepted.writtenFiles![0]!))).toBe(true);
    const rules = await service.listRules({ status: 'approved' });
    expect(rules.items.map((r) => r.id)).toContain('test.rule');
    await expect(
      service.decideProposal(human.proposal.id, { decision: 'reject', actor: { authType: 'local-token' } }),
    ).rejects.toMatchObject({ code: 'yaml-revision-conflict' });
    await expect(service.updateProposal(human.proposal.id, { title: 'again' })).rejects.toMatchObject({
      code: 'yaml-revision-conflict',
    });

    const projectProp = await service.createProposal({
      kind: 'rule',
      title: 'P',
      summary: '',
      proposedValue: baseRule({ id: 'p2' }),
      rationale: '',
      docRefs: [DOC_REF],
      source: 'mcp',
    });
    const editedByToken = await service.updateProposal(projectProp.proposal.id, {
      title: 'P2',
      etag: projectProp.etag,
      actor: { authType: 'project-token' },
    });
    expect(editedByToken.proposal.title).toBe('P2');
    await expect(
      service.updateProposal(human.proposal.id, { title: 'x', actor: { authType: 'project-token' } }),
    ).rejects.toMatchObject({ code: 'yaml-revision-conflict' });

    const rejectSource = await service.createProposal({
      kind: 'doc-sync',
      title: 'R',
      summary: '',
      proposedValue: {},
      rationale: '',
      docRefs: [DOC_REF],
    });
    const rejected = await service.decideProposal(rejectSource.proposal.id, {
      decision: 'reject',
      actor: { authType: 'local-token' },
    });
    expect(rejected.proposal.status).toBe('deprecated');
    expect(rejected.proposal.review.decision).toBe('rejected');

    const noDoc = await service.createProposal({
      kind: 'rule',
      title: 'NoDoc',
      summary: '',
      proposedValue: baseRule({ id: 'nodoc' }),
      rationale: '',
      docRefs: [],
    });
    await expect(
      service.decideProposal(noDoc.proposal.id, { decision: 'accept', actor: { authType: 'local-token' } }),
    ).rejects.toMatchObject({ code: 'doc-ref-required', status: 400 });
  });

  it('grants, expires, revokes, and matches exceptions', async () => {
    const root = fixtureProject();
    const service = new KnowledgeService(root, 1);
    await expect(
      service.grantException({ ruleId: 'r', scope: { files: ['src/**'] }, reason: '', expiresAt: null, actor: { authType: 'local-token' } }),
    ).rejects.toMatchObject({ code: 'invalid-input' });
    await expect(
      service.grantException({ ruleId: 'r', scope: { files: ['src/**'] }, reason: 'ok', expiresAt: undefined as unknown as null, actor: { authType: 'local-token' } }),
    ).rejects.toMatchObject({ code: 'invalid-input' });
    await expect(
      service.grantException({ ruleId: 'r', scope: {}, reason: 'ok', expiresAt: null, actor: { authType: 'local-token' } }),
    ).rejects.toMatchObject({ code: 'invalid-input' });

    const permanent = await service.grantException({
      ruleId: 'r',
      scope: { files: ['src/**'] },
      reason: 'legacy',
      expiresAt: null,
      actor: { authType: 'local-token' },
    });
    expect(permanent.exception.expiresAt).toBeNull();
    expect(isExceptionActive(permanent.exception)).toBe(true);
    expect(exceptionMatches(permanent.exception, { ruleId: 'r', files: ['src/a.ts'] })).toBe(true);
    expect(exceptionMatches(permanent.exception, { ruleId: 'other', files: ['src/a.ts'] })).toBe(false);

    const expiring = await service.grantException({
      ruleId: 'r',
      scope: { symbols: ['sym1'] },
      reason: 'temp',
      expiresAt: '2020-01-01T00:00:00.000Z',
      actor: { authType: 'local-token' },
    });
    expect(isExceptionActive(expiring.exception)).toBe(false);
    expect(exceptionMatches(expiring.exception, { ruleId: 'r', symbols: ['sym1'] })).toBe(true);

    const revoked = await service.revokeException(permanent.exception.id, { authType: 'dashboard-session' });
    expect(revoked.exception.status).toBe('deprecated');
    expect(revoked.exception.revokedAt).not.toBeNull();
    expect(isExceptionActive(revoked.exception)).toBe(false);
    await expect(service.revokeException(permanent.exception.id, { authType: 'dashboard-session' })).rejects.toMatchObject({
      code: 'yaml-revision-conflict',
    });
  });
});

async function buildFixtureSnapshot(root: string) {
  const opened = openArchitectureDatabase(path.join(mk('wai-gov-db-'), 'architecture.sqlite'));
  const result = await buildArchitectureSnapshot(opened.db, {
    projectId: 1,
    projectRoot: root,
    settings: TS_PROVIDER_SETTINGS,
    mode: 'full',
  });
  return { opened, result };
}

describe('deterministic contract engine', () => {
  it('evaluates all five seed rules, exceptions, insufficient evidence, advisory observations, and proposed rules', async () => {
    const root = fixtureProject();
    write(root, 'packages/weave-core/src/a.ts', "import { x } from '@weavecode/harness';\nexport const y = x;\n");
    write(root, 'packages/weave-server/web/src/lib/api/a.ts', "import { core } from '@weavecode/core';\nexport const z = core;\n");
    write(root, 'packages/weave-server/web/src/lib/api/b.ts', "import type { Core } from '@weavecode/core';\nexport type C = Core;\n");
    write(root, 'packages/weave-server/web/src/lib/sse.ts', "export const sse = () => new EventSource('/events');\n");
    write(root, 'packages/weave-server/web/src/other.ts', "export const bad = () => new EventSource('/other');\n");
    write(root, 'packages/weave-server/src/feature.ts', "export function f(h: string) { return h === 'claude'; }\n");
    write(root, 'packages/weave-server/src/feature.test.ts', "if (h === 'claude') {}\n");
    write(
      root,
      'packages/weave-server/src/daemon/mcp/registry.ts',
      "export const MCP_SERVERS: readonly McpServerDef[] = [{ name: 'weave-a', path: '/mcp/a', tools: [] }];\n",
    );
    write(
      root,
      'packages/weave-server/src/install/builtin-mcp.ts',
      "export const BUILTIN_MCP_SERVERS: readonly BuiltinMcpServer[] = [{ name: 'weave-a', path: '/mcp/a', description: '' }];\n",
    );
    write(
      root,
      'packages/weave-server/src/daemon/mcp/a.ts',
      "export function toolRequest() { return { method: 'GET', path: '/mcp/a' }; }\n",
    );
    write(
      root,
      'packages/weave-server/src/route.ts',
      "export function route(pathname: string) { return pathname === '/mcp/a'; }\n",
    );

    const service = new KnowledgeService(root, 1);
    for (const seed of SEED_ARCHITECTURE_RULES) {
      await approveRule(service, { ...seed, status: 'proposed' });
    }
    // advisory observation + insufficient evidence rules
    await approveRule(
      service,
      baseRule({
        id: 'test.adv',
        enforcement: 'advisory',
        severity: 'warning',
        condition: { kind: 'string-literal-pattern', pathGlobs: ['packages/weave-server/src/feature.ts'], contexts: ['comparison'], patterns: ['claude'] },
      }),
    );
    await approveRule(
      service,
      baseRule({
        id: 'test.insufficient',
        minimumEvidenceLevel: 'build-aware',
        condition: { kind: 'import-boundary', importers: ['packages/weave-core/src/**'], forbiddenTargets: ['@weavecode/harness'] },
      }),
    );
    // proposed rule must not produce violations
    const store = new YamlStore(root);
    store.writeYamlAtomic(
      store.idPath('rules', 'test.proposed'),
      { schemaVersion: 1, rules: [{ ...baseRule({ id: 'test.proposed' }), status: 'proposed' }] },
      {},
    );

    const { opened, result } = await buildFixtureSnapshot(root);
    try {
      expect(result.stats.edges).toBeGreaterThan(0);
      const check = await runArchitectureCheck(service, opened.db, 1, root, result.snapshotId, {
        includeObservations: true,
      });
      const ids = check.violations.map((v) => v.ruleId);
      expect(ids).toEqual(
        expect.arrayContaining([
          'arch.core-no-outbound',
          'arch.web-type-only-core-harness',
          'arch.sse-single-channel',
          'arch.server-no-harness-branches',
        ]),
      );
      expect(ids).not.toContain('arch.mcp-registry-closure');
      expect(ids).not.toContain('test.proposed');
      expect(check.violations.every((v) => v.ruleId !== 'test.adv')).toBe(true);
      expect(check.observations.some((o) => o.ruleId === 'test.adv')).toBe(true);
      expect(check.insufficientEvidence.some((i) => i.ruleId === 'test.insufficient')).toBe(true);
      expect(check.violations.find((v) => v.ruleId === 'arch.sse-single-channel')?.subjectRef).toContain('other.ts');
      expect(check.violations.some((v) => v.subjectRef.includes('feature.test.ts'))).toBe(false);
      expect(check.violations.some((v) => v.subjectRef.includes('b.ts'))).toBe(false);

      const granted = await service.grantException({
        ruleId: 'arch.core-no-outbound',
        scope: { files: ['packages/weave-core/src/**'] },
        reason: 'temporary',
        expiresAt: null,
        actor: { authType: 'local-token' },
      });
      const suppressed = await runArchitectureCheck(service, opened.db, 1, root, result.snapshotId, { now: Date.now() });
      expect(suppressed.violations.some((v) => v.ruleId === 'arch.core-no-outbound')).toBe(false);
      expect(suppressed.suppressedByException.find((s) => s.exceptionId === granted.exception.id)).toBeTruthy();
      const scoped = await runArchitectureCheck(service, opened.db, 1, root, result.snapshotId, {
        ruleIds: ['arch.core-no-outbound'],
      });
      expect(scoped.evaluatedRuleIds).toEqual(['arch.core-no-outbound']);
      expect(scoped.violations.length).toBe(0);

      await service.revokeException(granted.exception.id, { authType: 'local-token' });
      const recheck = await runArchitectureCheck(service, opened.db, 1, root, result.snapshotId);
      expect(recheck.violations.some((v) => v.ruleId === 'arch.core-no-outbound')).toBe(true);
      expect(suppressed.suppressedByException.find((s) => s.exceptionId === granted.exception.id)).toMatchObject({
        reason: 'temporary',
        expiresAt: null,
      });
      const expiring = await service.grantException({
        ruleId: 'arch.core-no-outbound',
        scope: { files: ['packages/weave-core/src/**'] },
        reason: 'expires soon',
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        actor: { authType: 'local-token' },
      });
      const afterExpiry = await runArchitectureCheck(service, opened.db, 1, root, result.snapshotId, {
        now: Date.parse(expiring.exception.expiresAt!) + 1000,
      });
      expect(afterExpiry.violations.some((v) => v.ruleId === 'arch.core-no-outbound')).toBe(true);
      expect(afterExpiry.expiredExceptions?.some((e) => e.exceptionId === expiring.exception.id)).toBe(true);
    } finally {
      opened.close();
    }
  }, 20_000);

  it('returns insufficient-evidence for MCP registry rule when structure parsing fails', async () => {
    const root = fixtureProject();
    write(root, 'packages/weave-server/src/daemon/mcp/registry.ts', "export const MCP_SERVERS = [];\n");
    write(root, 'packages/weave-server/src/install/builtin-mcp.ts', "export const BUILTIN_MCP_SERVERS = [];\n");
    const service = new KnowledgeService(root, 1);
    for (const seed of SEED_ARCHITECTURE_RULES) await approveRule(service, seed);
    const { opened, result } = await buildFixtureSnapshot(root);
    try {
      const check = await runArchitectureCheck(service, opened.db, 1, root, result.snapshotId);
      expect(check.insufficientEvidence.some((i) => i.ruleId === 'arch.mcp-registry-closure')).toBe(true);
      expect(check.violations.some((v) => v.ruleId === 'arch.mcp-registry-closure')).toBe(false);
    } finally {
      opened.close();
    }
  }, 20_000);

  it('short-circuits before loading facts when no approved deterministic rule applies', async () => {
    const root = fixtureProject();
    write(root, 'src/a.ts', 'export const a = 1;\n');
    const service = new KnowledgeService(root, 1);
    const { opened, result } = await buildFixtureSnapshot(root);
    try {
      const missingRoot = path.join(root, 'missing-root');
      const check = await runArchitectureCheck(service, opened.db, 1, missingRoot, result.snapshotId);
      expect(check).toEqual({
        projectId: 1,
        snapshotId: result.snapshotId,
        workspaceId: 'baseline',
        evaluatedRuleIds: [],
        status: 'completed',
        violations: [],
        observations: [],
        insufficientEvidence: [],
        suppressedByException: [],
        notApplicableRuleIds: [],
      });

      await approveRule(service, baseRule({ id: 'test.approved' }));
      const filtered = await runArchitectureCheck(service, opened.db, 1, missingRoot, result.snapshotId, {
        ruleIds: ['does-not-exist'],
      });
      expect(filtered.evaluatedRuleIds).toEqual([]);
      expect(filtered.notApplicableRuleIds).toEqual([]);
    } finally {
      opened.close();
    }
  }, 20_000);

  it('evaluates file-metric rules from lazy snapshot facts', async () => {
    const root = fixtureProject();
    write(root, 'src/big.ts', 'export function a() { return 1; }\nexport function b() { return 2; }\nexport function c() { return 3; }\nexport function d() { return 4; }\n');
    write(root, 'src/small.ts', 'export const x = 1;\n');
    const service = new KnowledgeService(root, 1);
    await approveRule(
      service,
      baseRule({
        id: 'test.symbol-metric',
        condition: { kind: 'file-metric', pathGlobs: ['src/**/*.ts'], metric: 'symbols', op: '>', value: 2 },
      }),
    );
    const { opened, result } = await buildFixtureSnapshot(root);
    try {
      const check = await runArchitectureCheck(service, opened.db, 1, root, result.snapshotId);
      expect(check.violations.map((v) => v.subjectRef)).toContain('file:src/big.ts');
      expect(check.violations.map((v) => v.subjectRef)).not.toContain('file:src/small.ts');

      const scoped = await runArchitectureCheck(service, opened.db, 1, root, result.snapshotId, {
        scope: { files: ['src/big.ts'] },
      });
      expect(scoped.violations.map((v) => v.subjectRef)).toEqual(['file:src/big.ts']);
    } finally {
      opened.close();
    }
  }, 20_000);
});

describe('seed rules and repository YAML', () => {
  it('ships five proposed rules with resolvable docRefs and schema-valid YAML in the repo', async () => {
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../..');
    expect(SEED_ARCHITECTURE_RULES).toHaveLength(5);
    expect(SEED_ARCHITECTURE_RULES.every((r) => r.status === 'proposed')).toBe(true);
    const service = new KnowledgeService(repoRoot, 1);
    const rules = await service.listRules();
    expect(rules.errors).toEqual([]);
    const ids = rules.items.map((r) => r.id);
    for (const seed of SEED_ARCHITECTURE_RULES) {
      expect(ids).toContain(seed.id);
      expect(rules.items.find((r) => r.id === seed.id)?.status).toBe('proposed');
      for (const ref of seed.docRefs) {
        expect(checkDocRef(repoRoot, ref)).toMatchObject({ ok: true });
      }
    }
    expect(existsSync(path.join(repoRoot, '.weave/architecture/rules/arch.core-no-outbound.yaml'))).toBe(true);
  });
});

describe('governance REST API', () => {
  it('enforces approval permissions, CAS, exceptions, and check routes', async () => {
    const { Readable } = await import('node:stream');
    const { handleArchitectureRoutes } = await import('../routes/architecture/index.js');
    const { runWithCallerAuth } = await import('../caller-scope.js');
    const { openDatabase } = await import('../../db/db.js');
    const { ProjectRepository } = await import('../../repositories/projects.js');
    const { ArchitectureService } = await import('../architecture/service.js');
    const prevData = process.env.WEAVE_DATA_DIR;
    process.env.WEAVE_DATA_DIR = mk('wai-gov-rest-data-');
    try {
      const root = fixtureProject();
      write(root, 'src/a.ts', "import { x } from 'forbidden-pkg';\nexport const y = x;\n");
      const mainDb = openDatabase(':memory:');
      const projects = new ProjectRepository(mainDb);
      const row = projects.register({ path: root, name: 'gov', token: 'tok', source: 'init' });
      const service = new ArchitectureService({ projects, getSettings: () => TS_PROVIDER_SETTINGS });
      const call = async (method: string, urlPath: string, body?: unknown, auth: 'local-token' | 'project-token' = 'local-token') => {
        const req = Readable.from([Buffer.from(body === undefined ? '' : JSON.stringify(body))]) as unknown as import('node:http').IncomingMessage;
        req.method = method;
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
        await runWithCallerAuth(auth, () =>
          handleArchitectureRoutes(req, res as unknown as import('node:http').ServerResponse, { projects, architecture: service } as never, url.pathname, url),
        );
        return { status: res.statusCode, body: out };
      };
      try {
        const knowledge = await service.knowledgeFor(row.id);
        await approveRule(knowledge, baseRule({ id: 'test.rest-rule' }));
        await service.indexAndWait(row.id, 'full');

        const created = await call('POST', `/projects/${row.id}/architecture/proposals`, {
          kind: 'rule',
          title: 'R2',
          summary: 'S',
          proposedValue: baseRule({ id: 'test.r2' }),
          rationale: 'why',
          docRefs: [DOC_REF],
        });
        expect(created.status).toBe(201);
        const proposal = created.body.proposal as { id: string; source: string; status: string };
        expect(proposal).toMatchObject({ source: 'human', status: 'proposed' });
        const etag = created.body.etag as string;

        const projectCreated = await call(
          'POST',
          `/projects/${row.id}/architecture/proposals`,
          { kind: 'doc-sync', title: 'PT', summary: '', proposedValue: {}, rationale: '' },
          'project-token',
        );
        expect(projectCreated.status).toBe(201);
        expect((projectCreated.body.proposal as { source: string }).source).toBe('mcp');
        const projectPropId = (projectCreated.body.proposal as { id: string }).id;
        const projectDecided = await call(
          'POST',
          `/projects/${row.id}/architecture/proposals/${projectPropId}/decide`,
          { decision: 'reject', note: 'project-scoped agent decision' },
          'project-token',
        );
        expect(projectDecided.status).toBe(200);
        expect((projectDecided.body.proposal as { review: { decision: string } }).review.decision).toBe('rejected');
        const projectException = await call(
          'POST',
          `/projects/${row.id}/architecture/exceptions`,
          { ruleId: 'test.rest-rule', scope: { files: ['docs/**'] }, reason: 'x', expiresAt: null },
          'project-token',
        );
        expect(projectException.status).toBe(201);

        const badPatch = await call('PATCH', `/projects/${row.id}/architecture/proposals/${proposal.id}`, {
          title: 'X',
          etag: 'wrong',
        });
        expect(badPatch.status).toBe(409);
        expect(badPatch.body.code).toBe('yaml-revision-conflict');
        const patched = await call('PATCH', `/projects/${row.id}/architecture/proposals/${proposal.id}`, {
          title: 'R2-edited',
          etag,
        });
        expect(patched.status).toBe(200);
        const patchedEtag = patched.body.etag as string;
        const decided = await call('POST', `/projects/${row.id}/architecture/proposals/${proposal.id}/decide`, {
          decision: 'accept',
          etag: patchedEtag,
        });
        expect(decided.status).toBe(200);
        expect((decided.body.proposal as { status: string }).status).toBe('approved');
        const repeated = await call('POST', `/projects/${row.id}/architecture/proposals/${proposal.id}/decide`, {
          decision: 'reject',
        });
        expect(repeated.status, JSON.stringify(repeated.body)).toBe(409);

        const rules = await call('GET', `/projects/${row.id}/architecture/rules?status=approved`);
        expect((rules.body.rules as Array<{ id: string }>).map((r) => r.id)).toContain('test.r2');

        const checked = await call('POST', `/projects/${row.id}/architecture/check`, {});
        expect(checked.status).toBe(200);
        expect((checked.body.violations as Array<{ ruleId: string }>).some((v) => v.ruleId === 'test.rest-rule')).toBe(true);
        const violations = await call('GET', `/projects/${row.id}/architecture/violations?ruleId=test.rest-rule`);
        expect(violations.status).toBe(200);
        expect((violations.body.items as Array<{ status: string }>)[0]?.status).toBe('open');

        const missingExpires = await call('POST', `/projects/${row.id}/architecture/exceptions`, {
          ruleId: 'test.rest-rule',
          scope: { files: ['src/**'] },
          reason: 'legacy',
        });
        expect(missingExpires.status).toBe(400);
        const granted = await call('POST', `/projects/${row.id}/architecture/exceptions`, {
          ruleId: 'test.rest-rule',
          scope: { files: ['src/**'] },
          reason: 'legacy',
          expiresAt: null,
        });
        expect(granted.status).toBe(201);
        const exceptionId = (granted.body.exception as { id: string }).id;
        const suppressed = await call('GET', `/projects/${row.id}/architecture/violations?ruleId=test.rest-rule&status=suppressed`);
        expect((suppressed.body.items as Array<{ status: string }>)[0]?.status).toBe('suppressed');
        const exceptions = await call('GET', `/projects/${row.id}/architecture/exceptions?ruleId=test.rest-rule`);
        expect((exceptions.body.exceptions as Array<{ active: boolean }>)[0]?.active).toBe(true);
        const revoked = await call('POST', `/projects/${row.id}/architecture/exceptions/${exceptionId}/revoke`, {});
        expect(revoked.status).toBe(200);
        expect((revoked.body.exception as { status: string }).status).toBe('deprecated');

        const composition = await call('GET', `/projects/${row.id}/architecture/composition?area=loc&color=knowledge`);
        expect(composition.status).toBe(200);
        expect((composition.body.root as { kind: string }).kind).toBe('project');
        expect((composition.body.root as { children?: unknown[] }).children?.length).toBeGreaterThan(0);
        const dependencies = await call('GET', `/projects/${row.id}/architecture/dependencies?groupBy=package`);
        expect(dependencies.status).toBe(200);
        expect((dependencies.body.nodes as unknown[]).length).toBeGreaterThan(0);
        const badArea = await call('GET', `/projects/${row.id}/architecture/composition?area=bogus`);
        expect(badArea.status).toBe(400);

        const review = await call('GET', `/projects/${row.id}/architecture/review`);
        expect(review.status).toBe(200);
        expect(Array.isArray(review.body.items)).toBe(true);
        const coverage = await call('GET', `/projects/${row.id}/architecture/coverage`);
        expect(coverage.status).toBe(200);
        const semantic = await call('POST', `/projects/${row.id}/architecture/semantic-review`, {});
        expect(semantic.status).toBe(409);
        expect(semantic.body.code).toBe('semantic-review-unavailable');
      } finally {
        service.close();
        mainDb.close();
      }
    } finally {
      if (prevData === undefined) delete process.env.WEAVE_DATA_DIR;
      else process.env.WEAVE_DATA_DIR = prevData;
    }
  }, 20_000);
});
