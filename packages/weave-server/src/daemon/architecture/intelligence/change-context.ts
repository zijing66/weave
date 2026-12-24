import type { DatabaseSync } from 'node:sqlite';
import type { AnalysisLevel, ArchitectureContract, ArchitectureModule, ArchitectureRule } from '@weavecode/core';
import { matchesAnyGlob } from '../knowledge/glob.js';
import type { SnapshotRow } from '../persistence/snapshot-store.js';
import {
  edgeLevel,
  evidenceRefOf,
  knowledgeStatusOf,
  loadEdgesFor,
  loadRuntimeEvidence,
  normalizeRelPaths,
  parseDegraded,
  relevantRuntimeEvidence,
  semanticCoverageByLevel,
  type EdgeRow,
} from './common.js';

export interface ChangeContextInput {
  files?: unknown;
  symbols?: unknown;
  task?: string;
  budgetChars?: number;
  workspaceId?: string;
}

const MAX_BUDGET = 24_000;
const DEFAULT_BUDGET = 8_000;

function isTestPath(file: string): boolean {
  return /(^|\/)(__tests__\/|.*\.(test|spec)\.[cm]?[jt]sx?$)/.test(file);
}

function testStem(file: string): string {
  return file.replace(/\.(test|spec)\.[cm]?[jt]sx?$/, '').replace(/^(.+)\/__tests__\//, '$1/');
}

function mentionMatches(text: string | undefined, value: string): boolean {
  if (!text) return false;
  const tokens = text.toLowerCase().split(/[^a-z0-9._/-]+/).filter((t) => t.length >= 3);
  if (tokens.length === 0) return false;
  const lower = value.toLowerCase();
  return tokens.some((token) => lower.includes(token));
}

function relevantModules(modules: ArchitectureModule[], files: string[], task?: string): ArchitectureModule[] {
  return modules.filter((module) => {
    if (files.some((f) => matchesAnyGlob(f, module.includedPaths) && !matchesAnyGlob(f, module.excludedPaths))) return true;
    if (mentionMatches(task, module.id) || mentionMatches(task, module.name)) return true;
    return module.responsibility.some((r) => mentionMatches(task, r));
  });
}

export function buildChangeContext(
  db: DatabaseSync,
  snapshot: SnapshotRow | null,
  knowledge: {
    modules: ArchitectureModule[];
    contracts: ArchitectureContract[];
    rules: ArchitectureRule[];
    decisions: Array<{ id: string; title: string; status: string; docRef: unknown; relatedModuleIds: string[]; relatedRuleIds: string[] }>;
    errors: string[];
  },
  input: ChangeContextInput,
): Record<string, unknown> {
  const workspaceId = input.workspaceId ?? 'baseline';
  const requestedFiles = normalizeRelPaths(Array.isArray(input.files) ? input.files : []);
  const requestedSymbols = Array.isArray(input.symbols)
    ? input.symbols.filter((x): x is string => typeof x === 'string' && x.trim() !== '')
    : [];
  const budgetChars = Math.max(500, Math.min(Math.trunc(input.budgetChars ?? DEFAULT_BUDGET) || DEFAULT_BUDGET, MAX_BUDGET));
  const empty = {
    snapshotId: snapshot?.snapshot_id ?? null,
    workspaceId,
    moduleHints: [] as unknown[],
    relatedSymbols: [] as unknown[],
    contracts: [] as unknown[],
    dependencies: { upstream: [] as unknown[], downstream: [] as unknown[] },
    forbiddenDependencies: [] as unknown[],
    relatedTests: [] as unknown[],
    currentWorkspaceDiff: null,
    recentDecisions: [] as unknown[],
    runtimeEvidence: [] as unknown[],
    rules: [] as unknown[],
    warnings: [] as string[],
    coverage: {
      snapshotId: snapshot?.snapshot_id ?? null,
      indexed: snapshot !== null,
      byLevel: snapshot ? semanticCoverageByLevel(db, snapshot.snapshot_id) : {},
      degradedReasons: snapshot ? parseDegraded(snapshot) : [],
    },
    budget: { usedChars: 0, truncated: false },
    evidenceRefs: [] as unknown[],
  };
  if (!snapshot) {
    empty.budget.usedChars = JSON.stringify(empty).length;
    return empty;
  }

  const warnings: string[] = [];
  const presentFiles = new Set(
    (
      db
        .prepare("SELECT file_path FROM snapshot_files WHERE snapshot_id = ? AND file_status = 'present'")
        .all(snapshot.snapshot_id) as Array<{ file_path: string }>
    ).map((r) => r.file_path),
  );
  const knownFiles = requestedFiles.filter((f) => presentFiles.has(f));
  const missingFiles = requestedFiles.filter((f) => !presentFiles.has(f));
  if (missingFiles.length > 0) warnings.push(`files-not-indexed:${missingFiles.slice(0, 5).join(',')}`);

  const symbolRows = requestedSymbols.length
    ? (db
        .prepare(
          `SELECT stable_symbol_key, file_path, name, qualified_name, kind, signature, analysis_level
           FROM symbols WHERE snapshot_id = ? AND (stable_symbol_key IN (${requestedSymbols.map(() => '?').join(',')})
             OR name IN (${requestedSymbols.map(() => '?').join(',')}))
           ORDER BY file_path ASC, start_line ASC LIMIT 100`,
        )
        .all(snapshot.snapshot_id, ...requestedSymbols, ...requestedSymbols) as Array<{
        stable_symbol_key: string;
        file_path: string;
        name: string;
        qualified_name: string | null;
        kind: string;
        signature: string | null;
        analysis_level: string;
      }>)
    : [];
  const inputFileSet = new Set([...knownFiles, ...symbolRows.map((s) => s.file_path)]);
  const inputSymbolSet = new Set([
    ...requestedSymbols,
    ...symbolRows.map((s) => s.stable_symbol_key),
  ]);

  const allSymbols: Array<{
    stable_symbol_key: string;
    file_path: string;
    name: string;
    qualified_name: string | null;
    kind: string;
    signature: string | null;
    analysis_level: string;
  }> = [];
  const inputFilesForSymbols = [...inputFileSet];
  for (let i = 0; i < inputFilesForSymbols.length && allSymbols.length < 3000; i += 300) {
    const chunk = inputFilesForSymbols.slice(i, i + 300);
    const rows = db
      .prepare(
        `SELECT stable_symbol_key, file_path, name, qualified_name, kind, signature, analysis_level
         FROM symbols WHERE snapshot_id = ? AND file_path IN (${chunk.map(() => '?').join(',')})
         ORDER BY file_path ASC, start_line ASC LIMIT 3000`,
      )
      .all(snapshot.snapshot_id, ...chunk) as typeof allSymbols;
    allSymbols.push(...rows);
  }

  const matchedModules = relevantModules(knowledge.modules, [...inputFileSet], input.task);
  const matchedModuleIds = new Set(matchedModules.map((m) => m.id));
  const moduleHints = matchedModules.map((m) => ({
    moduleId: m.id,
    name: m.name,
    status: m.status,
    knowledgeStatus: m.status,
    evidenceLevel: null as AnalysisLevel | null,
    matchedFiles: [...inputFileSet].filter((f) => matchesAnyGlob(f, m.includedPaths) && !matchesAnyGlob(f, m.excludedPaths)).slice(0, 20),
    docRefs: m.docRefs,
  }));

  const relatedSymbols = [
    ...symbolRows.map((s) => ({
      stableSymbolKey: s.stable_symbol_key,
      filePath: s.file_path,
      name: s.name,
      qualifiedName: s.qualified_name,
      kind: s.kind,
      signature: s.signature,
      analysisLevel: s.analysis_level,
      resolutionStatus: 'resolved',
      knowledgeStatus: 'observed' as const,
      evidenceLevel: knowledgeStatusLevel(s.analysis_level),
    })),
    ...allSymbols
      .filter((s) => inputFileSet.has(s.file_path) && !inputSymbolSet.has(s.stable_symbol_key))
      .map((s) => ({
        stableSymbolKey: s.stable_symbol_key,
        filePath: s.file_path,
        name: s.name,
        qualifiedName: s.qualified_name,
        kind: s.kind,
        signature: s.signature,
        analysisLevel: s.analysis_level,
        resolutionStatus: 'resolved',
        knowledgeStatus: 'observed' as const,
        evidenceLevel: knowledgeStatusLevel(s.analysis_level),
      })),
  ].slice(0, 80);

  const edges = inputFileSet.size === 0 ? [] : loadEdgesFor(db, snapshot.snapshot_id, {
    fromFiles: [...inputFileSet],
    toFiles: [...inputFileSet],
  });
  const edgeItem = (row: EdgeRow) => ({
    fromFile: row.from_file,
    fromSymbolKey: row.from_symbol_key,
    toFile: row.to_file,
    toSymbolKey: row.to_symbol_key,
    toRef: row.to_ref,
    relation: row.relation,
    resolutionStatus: row.resolution_status,
    confidence: row.confidence,
    evidenceKeys: row.evidence_id ? [row.evidence_id] : [],
    knowledgeStatus: 'observed' as const,
    evidenceLevel: edgeLevel(row),
  });
  const upstream = edges
    .filter((e) => e.from_file && inputFileSet.has(e.from_file))
    .slice(0, 80)
    .map(edgeItem);
  const downstream = edges
    .filter((e) => e.to_file && inputFileSet.has(e.to_file))
    .slice(0, 80)
    .map(edgeItem);

  const contracts = knowledge.contracts
    .filter((c) => {
      if (c.status !== 'approved') return false;
      const spec = c.spec;
      if ('moduleId' in spec) return matchedModuleIds.has(spec.moduleId);
      if (spec.kind === 'no-cycle') return spec.modules.some((id) => matchedModuleIds.has(id));
      return matchedModuleIds.has(spec.from) || spec.to.some((id) => matchedModuleIds.has(id));
    })
    .map((c) => ({
      id: c.id,
      name: c.name,
      description: c.description,
      spec: c.spec,
      status: c.status,
      knowledgeStatus: c.status,
      evidenceLevel: null as AnalysisLevel | null,
      docRefs: c.docRefs,
    }));

  const forbiddenDependencies = [
    ...matchedModules.flatMap((m) =>
      m.forbiddenDependencies.map((target) => ({
        moduleId: m.id,
        target,
        knowledgeStatus: m.status,
        evidenceLevel: null as AnalysisLevel | null,
      })),
    ),
    ...contracts
      .filter((c) => c.spec.kind === 'forbidden-dependencies')
      .flatMap((c) => {
        const spec = c.spec as { from: string; to: string[] };
        return spec.to.map((target) => ({
          moduleId: spec.from,
          target,
          knowledgeStatus: c.knowledgeStatus,
          evidenceLevel: null as AnalysisLevel | null,
        }));
      }),
  ].slice(0, 80);

  const testsByImport = new Set<string>();
  for (const e of edges) {
    if (e.resolution_status !== 'resolved') continue;
    if (e.from_file && isTestPath(e.from_file) && e.to_file && inputFileSet.has(e.to_file)) {
      testsByImport.add(e.from_file);
    }
  }
  const stems = new Set([...inputFileSet].map((f) => f.replace(/\.[^./]+$/, '')));
  const relatedTests = [...presentFiles]
    .filter((f) => {
      if (!isTestPath(f)) return false;
      if (testsByImport.has(f)) return true;
      return stems.has(testStem(f));
    })
    .slice(0, 40)
    .map((file) => ({
      file,
      inferred: !testsByImport.has(file),
      reason: testsByImport.has(file) ? 'resolved-import' : 'path-convention',
      resolutionStatus: testsByImport.has(file) ? 'resolved' : 'inferred',
      knowledgeStatus: 'observed' as const,
      evidenceLevel: 'syntax' as const,
    }));

  const recentDecisions = knowledge.decisions
    .filter((d) => d.relatedModuleIds.some((id) => matchedModuleIds.has(id)) ||
      (input.task ? mentionMatches(input.task, d.title) : false) ||
      (matchedModuleIds.size === 0 && knowledge.decisions.length > 0))
    .slice(0, 10)
    .map((d) => ({
      id: d.id,
      title: d.title,
      status: knowledgeStatusOf(d.status),
      knowledgeStatus: knowledgeStatusOf(d.status),
      evidenceLevel: null as AnalysisLevel | null,
      docRef: d.docRef,
      relatedModuleIds: d.relatedModuleIds,
    }));

  const rules = knowledge.rules
    .filter((r) => r.status === 'approved')
    .map((r) => ({
      ruleId: r.id,
      name: r.name,
      description: r.description,
      severity: r.severity,
      enforcement: r.enforcement,
      mode: r.mode,
      status: r.status,
      knowledgeStatus: r.status,
      evidenceLevel: null as AnalysisLevel | null,
    }))
    .slice(0, 60);

  const runtimeRows = loadRuntimeEvidence(db, snapshot.snapshot_id);
  const runtimeHints = new Set<string>([
    ...matchedModules.flatMap((m) => [m.id, `module:${m.id}`, `mod:${m.id}`, m.name]),
    ...[...inputFileSet].flatMap((file) => [file, `file:${file}`]),
    ...requestedSymbols.flatMap((symbol) => [symbol, `symbol:${symbol}`]),
  ]);
  const runtimeEvidence = relevantRuntimeEvidence(runtimeRows, runtimeHints);
  const evidenceRefs = [
    ...new Map([
      ...[...upstream, ...downstream].length === 0
        ? []
        : edges
            .filter((e) => (e.from_file && inputFileSet.has(e.from_file)) || (e.to_file && inputFileSet.has(e.to_file)))
            .slice(0, 200)
            .map((e) => [e.evidence_id ?? e.edge_key, evidenceRefOf(e)])
            .filter((entry): entry is [string, NonNullable<ReturnType<typeof evidenceRefOf>>] => entry[1] !== null),
      ...runtimeEvidence.map((item) => [item.evidenceId, { key: item.evidenceId, source: 'runtime' }] as const),
    ]).values(),
  ].slice(0, 100);

  if (knowledge.errors.length > 0) warnings.push('knowledge-has-invalid-files');

  const response: Record<string, unknown> = {
    ...empty,
    moduleHints,
    relatedSymbols,
    contracts,
    dependencies: { upstream, downstream },
    forbiddenDependencies,
    relatedTests,
    currentWorkspaceDiff: null,
    recentDecisions,
    runtimeEvidence,
    rules,
    warnings,
    evidenceRefs,
  };
  const trimOrder: Array<{ section: string; key: string; nested?: string }> = [
    { section: 'relatedTests', key: 'relatedTests' },
    { section: 'recentDecisions', key: 'recentDecisions' },
    { section: 'runtimeEvidence', key: 'runtimeEvidence' },
    { section: 'dependencies.upstream', key: 'dependencies', nested: 'upstream' },
    { section: 'dependencies.downstream', key: 'dependencies', nested: 'downstream' },
    { section: 'contracts', key: 'contracts' },
    { section: 'rules', key: 'rules' },
    { section: 'forbiddenDependencies', key: 'forbiddenDependencies' },
    { section: 'relatedSymbols', key: 'relatedSymbols' },
    { section: 'moduleHints', key: 'moduleHints' },
  ];
  let truncated = false;
  const measure = (): number => JSON.stringify(response).length;
  for (const target of trimOrder) {
    while (measure() > budgetChars) {
      const container = response[target.key] as unknown[] | Record<string, unknown[]>;
      const list = target.nested ? (container as Record<string, unknown[]>)[target.nested]! : (container as unknown[]);
      if (list.length === 0) break;
      list.pop();
      truncated = true;
    }
    if (measure() <= budgetChars) break;
  }
  if (truncated) response.warnings = [...warnings, 'budget-truncated'];
  const usedChars = measure();
  response.budget = { usedChars: Math.min(usedChars, budgetChars), truncated };
  return response;
}

function knowledgeStatusLevel(level: string): AnalysisLevel | null {
  return level === 'syntax' || level === 'static-semantic' || level === 'build-aware' || level === 'runtime-evidence'
    ? level
    : null;
}
