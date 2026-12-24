import { describe, it, expect, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ArchitectureContract, ArchitectureModule, ArchitectureRule } from '@weavecode/core';
import { buildArchitectureSnapshot } from '../architecture/index/pipeline.js';
import { openArchitectureDatabase } from '../architecture/persistence/database.js';
import { buildHealthMetrics } from '../architecture/health/metrics/index.js';
import { DEFAULT_ARCHITECTURE_SETTINGS } from '../settings/schema.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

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

function mod(id: string, includedPaths: string[], forbiddenDependencies: string[] = []): ArchitectureModule {
  return {
    schemaVersion: 1,
    id,
    name: id,
    description: '',
    responsibility: [],
    includedPaths,
    excludedPaths: [],
    allowedDependencies: [],
    forbiddenDependencies,
    status: 'approved',
    evidenceRefs: [],
    docRefs: [],
    decisionRefs: [],
    revision: 1,
    createdAt: '2026-12-24T00:00:00.000Z',
    updatedAt: '2026-12-24T00:00:00.000Z',
  };
}

function contract(id: string, spec: ArchitectureContract['spec']): ArchitectureContract {
  return {
    schemaVersion: 1,
    id,
    name: id,
    description: '',
    spec,
    status: 'approved',
    docRefs: [],
    evidenceRefs: [],
    revision: 1,
    createdAt: '2026-12-24T00:00:00.000Z',
    updatedAt: '2026-12-24T00:00:00.000Z',
  };
}

function rule(id: string): ArchitectureRule {
  return {
    schemaVersion: 1,
    id,
    name: id,
    description: '',
    severity: 'error',
    enforcement: 'mandatory',
    mode: 'deterministic',
    status: 'approved',
    minimumEvidenceLevel: 'syntax',
    condition: { kind: 'import-boundary', importers: [], forbiddenTargets: [] },
    rationale: '',
    docRefs: [],
    evidenceRefs: [],
    revision: 1,
    createdAt: '2026-12-24T00:00:00.000Z',
    updatedAt: '2026-12-24T00:00:00.000Z',
  };
}

function byId<T extends { id: string }>(items: T[], id: string): T {
  const found = items.find((item) => item.id === id);
  if (!found) throw new Error(`missing metric ${id}`);
  return found;
}

describe('language-agnostic health metrics', () => {
  it('returns every registered metric as na when no snapshot exists', () => {
    const cache = mk('wai-health-empty-');
    const opened = openArchitectureDatabase(path.join(cache, 'architecture.sqlite'));
    try {
      const metrics = buildHealthMetrics(opened.db, null, { modules: [], rules: [], contracts: [] });
      expect(metrics).toHaveLength(17);
      expect(new Set(metrics.map((m) => m.id)).size).toBe(17);
      expect(metrics.every((m) => m.status === 'na')).toBe(true);
      expect(metrics.every((m) => typeof m.family === 'string' && typeof m.formulaVersion === 'string')).toBe(true);
      expect(metrics.every((m) => m.coverage && m.basis && Array.isArray(m.evidenceRefs))).toBe(true);
    } finally {
      opened.close();
    }
  });

  it('evaluates contracts independently from module forbiddenDependencies and reports rule checks', async () => {
    const root = mk('wai-health-contract-');
    const cache = mk('wai-health-contract-cache-');
    write(root, 'src/a.ts', "import { b } from './b.js';\nexport function alpha() { return b; }\n");
    write(root, 'src/b.ts', 'export const b = 1;\n');
    write(root, 'src/c.ts', 'export const c = 1;\n');
    const opened = openArchitectureDatabase(path.join(cache, 'architecture.sqlite'));
    try {
      const result = await buildArchitectureSnapshot(opened.db, {
        projectId: 1,
        projectRoot: root,
        settings: DEFAULT_ARCHITECTURE_SETTINGS,
        mode: 'full',
      });
      const knowledge = {
        modules: [mod('a', ['src/a.ts']), mod('b', ['src/b.ts']), mod('c', ['src/c.ts'])],
        rules: [rule('arch.rule-one')],
        contracts: [
          contract('c-forbid', { kind: 'forbidden-dependencies', from: 'a', to: ['b'] }),
          contract('c-allow', { kind: 'allowed-dependencies', from: 'a', to: ['c'] }),
        ],
      };
      const metrics = buildHealthMetrics(opened.db, result.snapshotId, knowledge, root, {
        workspaceId: 'baseline',
        thresholds: { 'module-coupling': { warning: 0, error: 2, comparator: 'gt' } },
        ruleCheck: {
          projectId: 1,
          snapshotId: result.snapshotId,
          workspaceId: 'baseline',
          evaluatedRuleIds: ['arch.rule-one'],
          status: 'completed',
          violations: [
            {
              ruleId: 'arch.rule-one',
              severity: 'error',
              enforcement: 'mandatory',
              subjectRef: 'symbol:a',
              evidenceKeys: [],
              message: 'violation',
            },
          ],
          observations: [],
          insufficientEvidence: [],
          suppressedByException: [],
          notApplicableRuleIds: [],
        },
      });
      expect(byId(metrics, 'forbidden-dependency')).toMatchObject({ status: 'ok', value: 0 });
      expect(byId(metrics, 'contract-violation')).toMatchObject({ status: 'error', value: 2 });
      expect(byId(metrics, 'allowed-boundary-violation')).toMatchObject({ status: 'error', value: 1 });
      expect(byId(metrics, 'rule-violation')).toMatchObject({ status: 'warning', value: 1 });
      expect(byId(metrics, 'module-coupling')).toMatchObject({
        status: 'warning',
        thresholds: { warning: 0, error: 2, comparator: 'gt' },
      });
      expect(byId(metrics, 'contract-violation').evidenceRefs.length).toBeGreaterThan(0);
    } finally {
      opened.close();
    }
  });

  it('detects dependency SCCs while ignoring documentation and call edges', async () => {
    const root = mk('wai-health-cycle-');
    const cache = mk('wai-health-cycle-cache-');
    write(root, 'src/a.ts', "import { b } from './b.js';\nexport const a = b;\n");
    write(root, 'src/b.ts', "import { a } from './a.js';\nexport const b = a;\n");
    write(root, 'docs/x.md', 'See [y](./y.md) and `src/a.ts`.\n');
    write(root, 'docs/y.md', 'See [x](./x.md) and `src/b.ts`.\n');
    const opened = openArchitectureDatabase(path.join(cache, 'architecture.sqlite'));
    try {
      const result = await buildArchitectureSnapshot(opened.db, {
        projectId: 1,
        projectRoot: root,
        settings: DEFAULT_ARCHITECTURE_SETTINGS,
        mode: 'full',
      });
      const metrics = buildHealthMetrics(opened.db, result.snapshotId, {
        modules: [],
        rules: [],
        contracts: [],
      });
      const cycles = byId(metrics, 'circular-dependency');
      expect(cycles).toMatchObject({ status: 'warning', value: 1 });
      expect(cycles.reason).toContain('documentation excluded');
    } finally {
      opened.close();
    }
  });

  it('computes baseline-dependent drift and API instability metrics', async () => {
    const root = mk('wai-health-evolution-');
    const cache = mk('wai-health-evolution-cache-');
    write(root, 'src/a.ts', "import { b } from './b.js';\nexport function alpha() { return b; }\n");
    write(root, 'src/b.ts', 'export const b = 1;\n');
    const opened = openArchitectureDatabase(path.join(cache, 'architecture.sqlite'));
    try {
      const first = await buildArchitectureSnapshot(opened.db, {
        projectId: 1,
        projectRoot: root,
        settings: DEFAULT_ARCHITECTURE_SETTINGS,
        mode: 'full',
      });
      const withoutBaseline = buildHealthMetrics(opened.db, first.snapshotId, {
        modules: [
          mod('a', ['src/a.ts']),
          mod('b', ['src/b.ts']),
          mod('c', ['src/c.ts']),
        ],
        rules: [],
        contracts: [],
      });
      expect(byId(withoutBaseline, 'api-instability').status).toBe('na');
      expect(byId(withoutBaseline, 'architecture-drift').status).toBe('na');

      write(root, 'src/a.ts', "import { b } from './b.js';\nexport function alpha(n: number) { return b + n; }\n");
      write(root, 'src/c.ts', 'export const c = 1;\n');
      const second = await buildArchitectureSnapshot(opened.db, {
        projectId: 1,
        projectRoot: root,
        settings: DEFAULT_ARCHITECTURE_SETTINGS,
        mode: 'full',
      });
      const metrics = buildHealthMetrics(opened.db, second.snapshotId, {
        modules: [
          mod('a', ['src/a.ts']),
          mod('b', ['src/b.ts']),
          mod('c', ['src/c.ts']),
        ],
        rules: [],
        contracts: [],
      });
      expect(byId(metrics, 'api-instability')).toMatchObject({ status: 'warning' });
      expect(byId(metrics, 'api-instability').value).toBeGreaterThanOrEqual(1);
      expect(byId(metrics, 'architecture-drift').value).not.toBeNull();
    } finally {
      opened.close();
    }
  });

  it('computes the same structural metrics for equivalent TS and JS projects', async () => {
    const cacheTs = mk('wai-health-lang-cache-ts-');
    const cacheJs = mk('wai-health-lang-cache-js-');
    const openedTs = openArchitectureDatabase(path.join(cacheTs, 'architecture.sqlite'));
    const openedJs = openArchitectureDatabase(path.join(cacheJs, 'architecture.sqlite'));
    const roots = [mk('wai-health-ts-'), mk('wai-health-js-')];
    try {
      write(roots[0]!, 'src/a.ts', "import { b } from './b.js';\nexport const a = b;\n");
      write(roots[0]!, 'src/b.ts', 'export const b = 1;\n');
      write(roots[1]!, 'src/a.js', "import { b } from './b.js';\nexport const a = b;\n");
      write(roots[1]!, 'src/b.js', 'export const b = 1;\n');
      const tsResult = await buildArchitectureSnapshot(openedTs.db, {
        projectId: 1,
        projectRoot: roots[0]!,
        settings: DEFAULT_ARCHITECTURE_SETTINGS,
        mode: 'full',
      });
      const jsResult = await buildArchitectureSnapshot(openedJs.db, {
        projectId: 1,
        projectRoot: roots[1]!,
        settings: DEFAULT_ARCHITECTURE_SETTINGS,
        mode: 'full',
      });
      const ids = [
        'resolution-coverage',
        'unresolved-edge-ratio',
        'parse-failure-rate',
        'semantic-analysis-coverage',
        'fact-coverage',
        'circular-dependency',
        'forbidden-dependency',
        'module-coupling',
        'unmodeled-files-ratio',
      ];
      const tsMetrics = buildHealthMetrics(openedTs.db, tsResult.snapshotId, {
        modules: [],
        rules: [],
        contracts: [],
      });
      const jsMetrics = buildHealthMetrics(openedJs.db, jsResult.snapshotId, {
        modules: [],
        rules: [],
        contracts: [],
      });
      for (const id of ids) {
        const tsMetric = byId(tsMetrics, id);
        const jsMetric = byId(jsMetrics, id);
        expect({ status: tsMetric.status, value: tsMetric.value }).toEqual({
          status: jsMetric.status,
          value: jsMetric.value,
        });
      }
    } finally {
      openedTs.close();
      openedJs.close();
    }
  });

  it('keeps metric evaluators free of language, extension, and provider-id special cases', () => {
    const dir = path.resolve(import.meta.dirname, '..', 'architecture', 'health', 'metrics');
    const source = readdirSync(dir)
      .filter((name) => name.endsWith('.ts'))
      .map((name) => readFileSync(path.join(dir, name), 'utf-8'))
      .join('\n');
    expect(source).not.toMatch(/languageForExtension|\.endsWith\(['"]\.(?:ts|js|py|rs|go|java)|providerId\s*===|manifest\.id\s*===/);
  });
});
