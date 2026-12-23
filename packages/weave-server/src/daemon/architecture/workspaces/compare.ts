import type { DatabaseSync } from 'node:sqlite';
import type {
  ArchitectureContract,
  ArchitectureModule,
  ArchitectureRule,
  WorkspaceCompareResponse,
} from '@weavecode/core';
import type { KnowledgeService } from '../knowledge/knowledge-service.js';
import { matchesAnyGlob } from '../knowledge/glob.js';
import { runArchitectureCheck } from '../rules/engine.js';
import { loadRuleFacts, type RuleFacts, type SnapshotFactEdge, type SnapshotFactFile } from '../rules/facts.js';
import { evaluateRule } from '../rules/rules.js';
import type { SnapshotRow } from '../persistence/snapshot-store.js';
import { checkDocRef } from '../knowledge/doc-refs.js';

interface FileRow {
  file_path: string;
  blob_hash: string;
  file_status: string;
  analysis_level?: string | null;
}

function filesOf(db: DatabaseSync, snapshotId: string): Map<string, FileRow> {
  const rows = db
    .prepare('SELECT file_path, blob_hash, file_status FROM snapshot_files WHERE snapshot_id = ?')
    .all(snapshotId) as unknown as FileRow[];
  return new Map(rows.filter((r) => r.file_status === 'present').map((r) => [r.file_path, r]));
}

function symbolsOf(db: DatabaseSync, snapshotId: string): Map<string, Record<string, unknown>> {
  const rows = db
    .prepare(
      `SELECT stable_symbol_key AS key, file_path AS file, name, qualified_name, kind, signature, identity_quality
       FROM symbols WHERE snapshot_id = ?`,
    )
    .all(snapshotId) as Array<Record<string, unknown>>;
  return new Map(rows.map((r) => [String(r.key), r]));
}

function edgesOf(db: DatabaseSync, snapshotId: string): Map<string, Record<string, unknown>> {
  const rows = db
    .prepare(
      `SELECT edge_key, from_symbol_key AS fromKey, to_symbol_key AS toKey, to_ref AS toRef, relation,
              resolution_status AS resolutionStatus, type_only AS typeOnly, re_export AS reExport
       FROM edges WHERE snapshot_id = ?`,
    )
    .all(snapshotId) as Array<Record<string, unknown>>;
  const out = new Map<string, Record<string, unknown>>();
  for (const row of rows) {
    const key = `${String(row.fromKey)}|${String(row.toKey ?? row.toRef ?? '')}|${String(row.relation)}`;
    out.set(key, row);
  }
  return out;
}

function identityStats(db: DatabaseSync, snapshotId: string): Record<string, number> {
  const rows = db
    .prepare('SELECT COALESCE(identity_quality, ?) AS level, COUNT(*) AS n FROM symbols WHERE snapshot_id = ? GROUP BY level')
    .all('unknown', snapshotId) as Array<{ level: string; n: number }>;
  const out: Record<string, number> = {};
  for (const row of rows) out[row.level] = Number(row.n);
  return out;
}

function snapshotCoverage(db: DatabaseSync, snapshot: SnapshotRow): Record<string, unknown> {
  const counts = db.prepare('SELECT COUNT(*) AS n FROM snapshot_files WHERE snapshot_id = ?').get(snapshot.snapshot_id) as { n?: number };
  const levels = db
    .prepare("SELECT COALESCE(analysis_level, 'syntax') AS level, COUNT(*) AS n FROM evidence WHERE snapshot_id = ? GROUP BY level")
    .all(snapshot.snapshot_id) as Array<{ level: string; n: number }>;
  let degraded: string[] = [];
  try {
    const parsed: unknown = snapshot.degraded_reasons_json ? JSON.parse(snapshot.degraded_reasons_json) : [];
    degraded = Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    degraded = [];
  }
  return {
    snapshotFiles: Number(counts?.n ?? 0),
    semanticCoverage: Object.fromEntries(levels.map((l) => [l.level, Number(l.n)])),
    degradedReasons: degraded,
  };
}

function moduleFor(file: string, modules: ArchitectureModule[]): ArchitectureModule | null {
  return modules.find((m) => matchesAnyGlob(file, m.includedPaths) && !matchesAnyGlob(file, m.excludedPaths)) ?? null;
}

function violationKey(v: { ruleId: string; subjectRef: string; objectRef?: string }): string {
  return `${v.ruleId}|${v.subjectRef}|${v.objectRef ?? ''}`;
}

export async function compareSnapshots(args: {
  db: DatabaseSync;
  knowledge: KnowledgeService;
  projectId: number;
  projectRoot: string;
  a: { workspaceId: string; kind: 'baseline' | 'session-worktree'; snapshot: SnapshotRow };
  b: { workspaceId: string; kind: 'baseline' | 'session-worktree'; snapshot: SnapshotRow };
  includeRules?: boolean;
  includeEvidence?: boolean;
}): Promise<WorkspaceCompareResponse> {
  const { db, knowledge, projectId, projectRoot, a, b } = args;
  const filesA = filesOf(db, a.snapshot.snapshot_id);
  const filesB = filesOf(db, b.snapshot.snapshot_id);
  const addedFiles = [...filesB.keys()].filter((f) => !filesA.has(f)).sort();
  const removedFiles = [...filesA.keys()].filter((f) => !filesB.has(f)).sort();
  const modifiedFiles = [...filesA.keys()]
    .filter((f) => filesB.has(f) && filesA.get(f)!.blob_hash !== filesB.get(f)!.blob_hash)
    .sort();
  const renamed: Array<{ from: string; to: string }> = [];
  const matchedRemoved = new Set<string>();
  const matchedAdded = new Set<string>();
  for (const to of addedFiles) {
    const hash = filesB.get(to)!.blob_hash;
    for (const from of removedFiles) {
      if (matchedRemoved.has(from)) continue;
      if (filesA.get(from)!.blob_hash !== hash) continue;
      renamed.push({ from, to });
      matchedRemoved.add(from);
      matchedAdded.add(to);
      break;
    }
  }
  const files = {
    added: addedFiles.filter((f) => !matchedAdded.has(f)).map((filePath) => ({ filePath, blobHash: filesB.get(filePath)!.blob_hash })),
    removed: removedFiles.filter((f) => !matchedRemoved.has(f)).map((filePath) => ({ filePath, blobHash: filesA.get(filePath)!.blob_hash })),
    modified: modifiedFiles.map((filePath) => ({ filePath, beforeHash: filesA.get(filePath)!.blob_hash, afterHash: filesB.get(filePath)!.blob_hash })),
    renamed: renamed.sort((x, y) => x.from.localeCompare(y.from) || x.to.localeCompare(y.to)),
  };

  const symA = symbolsOf(db, a.snapshot.snapshot_id);
  const symB = symbolsOf(db, b.snapshot.snapshot_id);
  const symbolAdded = [...symB.keys()]
    .filter((k) => !symA.has(k))
    .map((key) => {
      const row = symB.get(key)!;
      return { key, file: String(row.file), name: String(row.name), kind: String(row.kind), identityQuality: String(row.identity_quality ?? 'unknown') };
    });
  const symbolRemoved = [...symA.keys()]
    .filter((k) => !symB.has(k))
    .map((key) => {
      const row = symA.get(key)!;
      return { key, file: String(row.file), name: String(row.name), kind: String(row.kind), identityQuality: String(row.identity_quality ?? 'unknown') };
    });
  const symbolChanged: WorkspaceCompareResponse['diff']['symbols']['changed'] = [];
  for (const key of [...symA.keys()].filter((k) => symB.has(k))) {
    const before = symA.get(key)!;
    const after = symB.get(key)!;
    const changed =
      before.qualified_name !== after.qualified_name ||
      before.signature !== after.signature ||
      before.kind !== after.kind ||
      before.file !== after.file;
    if (!changed) continue;
    symbolChanged.push({
      key,
      file: String(after.file),
      before: {
        qualifiedName: before.qualified_name as string | null,
        signature: before.signature as string | null,
        kind: String(before.kind),
      },
      after: {
        qualifiedName: after.qualified_name as string | null,
        signature: after.signature as string | null,
        kind: String(after.kind),
      },
      identityQuality: String(after.identity_quality ?? 'unknown'),
    });
  }
  const sortByKey = <T extends { key: string }>(items: T[]): T[] => items.sort((x, y) => x.key.localeCompare(y.key));

  const edgesA = edgesOf(db, a.snapshot.snapshot_id);
  const edgesB = edgesOf(db, b.snapshot.snapshot_id);
  const edgeAdded = [...edgesB.keys()].filter((k) => !edgesA.has(k)).map((k) => edgesB.get(k)!);
  const edgeRemoved = [...edgesA.keys()].filter((k) => !edgesB.has(k)).map((k) => edgesA.get(k)!);
  const edgeChanged: WorkspaceCompareResponse['diff']['edges']['changed'] = [];
  for (const key of [...edgesA.keys()].filter((k) => edgesB.has(k))) {
    const before = edgesA.get(key)!;
    const after = edgesB.get(key)!;
    if (
      before.resolutionStatus !== after.resolutionStatus ||
      before.typeOnly !== after.typeOnly ||
      before.reExport !== after.reExport
    ) {
      edgeChanged.push({ before, after });
    }
  }

  const modules = (await knowledge.listModules('approved')).items;
  const changedModuleSet = new Set<string>();
  for (const file of [...modifiedFiles, ...addedFiles, ...removedFiles]) {
    const module = moduleFor(file, modules);
    if (module) changedModuleSet.add(module.id);
  }
  const publicApiChanged: WorkspaceCompareResponse['diff']['publicApi']['changed'] = [];
  for (const sym of [...symbolAdded, ...symbolRemoved, ...symbolChanged]) {
    const module = moduleFor(sym.file, modules);
    if (!module) continue;
    const name = 'name' in sym ? sym.name : sym.key;
    if (module.publicSymbols && module.publicSymbols.length > 0 && !module.publicSymbols.includes(name)) continue;
    if (!module.publicSymbols || module.publicSymbols.length === 0) {
      const kind = 'kind' in sym ? sym.kind : sym.after.kind;
      if (kind !== 'function' && kind !== 'class' && kind !== 'interface' && kind !== 'type') continue;
    }
    publicApiChanged.push({ key: sym.key, file: sym.file, name, moduleId: module.id });
  }
  publicApiChanged.sort((x, y) => x.key.localeCompare(y.key));

  let newViolations: Array<Record<string, unknown>> = [];
  let resolvedViolations: Array<Record<string, unknown>> = [];
  if (args.includeRules !== false) {
    try {
      const checkA = await runArchitectureCheck(knowledge, db, projectId, projectRoot, a.snapshot.snapshot_id, { workspaceId: a.workspaceId });
      const checkB = await runArchitectureCheck(knowledge, db, projectId, projectRoot, b.snapshot.snapshot_id, { workspaceId: b.workspaceId });
      const mapA = new Map(checkA.violations.map((v) => [violationKey(v), v]));
      const mapB = new Map(checkB.violations.map((v) => [violationKey(v), v]));
      newViolations = checkB.violations.filter((v) => !mapA.has(violationKey(v))) as unknown as Array<Record<string, unknown>>;
      resolvedViolations = checkA.violations.filter((v) => !mapB.has(violationKey(v))) as unknown as Array<Record<string, unknown>>;
    } catch {
      /* rule diff is best-effort */
    }
  }
  const risks: WorkspaceCompareResponse['diff']['risks']['items'] = [];
  for (const v of newViolations) {
    risks.push({
      kind: 'rule-violation',
      severity: String(v.severity ?? 'warning'),
      description: `${String(v.ruleId)}: ${String(v.message ?? v.subjectRef ?? '')}`,
      evidenceRefs: Array.isArray(v.evidenceKeys) ? (v.evidenceKeys as string[]) : [],
    });
  }
  const identityA = identityStats(db, a.snapshot.snapshot_id);
  const identityB = identityStats(db, b.snapshot.snapshot_id);
  const uncertain = [...symbolAdded, ...symbolRemoved, ...symbolChanged].some((s) => s.identityQuality === 'syntax-location-v1');
  return {
    a: { workspaceId: a.workspaceId, snapshotId: a.snapshot.snapshot_id, kind: a.kind },
    b: { workspaceId: b.workspaceId, snapshotId: b.snapshot.snapshot_id, kind: b.kind },
    diff: {
      files,
      symbols: {
        added: sortByKey(symbolAdded),
        removed: sortByKey(symbolRemoved),
        changed: sortByKey(symbolChanged),
      },
      edges: {
        added: edgeAdded,
        removed: edgeRemoved,
        changed: edgeChanged,
      },
      modules: { added: [], removed: [], changed: [...changedModuleSet].sort() },
      publicApi: { changed: publicApiChanged },
      rules: { newViolations, resolvedViolations },
      risks: { items: risks },
      coverage: { a: snapshotCoverage(db, a.snapshot), b: snapshotCoverage(db, b.snapshot) },
    },
    identityQuality: { a: identityA, b: identityB, uncertain },
    truncated: false,
    warnings: [],
  };
}

function mergeFileRows(db: DatabaseSync, targetId: string, sourceId: string): FileRow[] {
  const target = filesOf(db, targetId);
  const source = filesOf(db, sourceId);
  const merged = new Map<string, FileRow>(target);
  for (const [file, row] of source) merged.set(file, { ...row, file_path: file });
  return [...merged.values()];
}

function mergeSymbolRows(db: DatabaseSync, targetId: string, sourceId: string): Array<Record<string, unknown>> {
  const rows = db
    .prepare(
      `SELECT stable_symbol_key, file_path, name, qualified_name, kind, signature, start_line, start_column,
              end_line, end_column, analysis_level, resolution_status, identity_quality
       FROM symbols WHERE snapshot_id IN (?, ?)`,
    )
    .all(targetId, sourceId) as Array<Record<string, unknown>>;
  const map = new Map<string, Record<string, unknown>>();
  for (const row of rows) map.set(String(row.stable_symbol_key), row);
  return [...map.values()];
}

function mergeEdges(db: DatabaseSync, targetId: string, sourceId: string): Array<Record<string, unknown>> {
  const rows = db
    .prepare(
      `SELECT edge_key, from_symbol_key, to_symbol_key, to_ref, relation, origin, confidence,
              resolution_status, type_only, re_export, evidence_id, metadata_json,
              (SELECT file_path FROM symbols s WHERE s.snapshot_id = e.snapshot_id AND s.stable_symbol_key = e.from_symbol_key) AS from_file,
              (SELECT file_path FROM symbols s WHERE s.snapshot_id = e.snapshot_id AND s.stable_symbol_key = e.to_symbol_key) AS to_file
       FROM edges e WHERE snapshot_id IN (?, ?)`,
    )
    .all(targetId, sourceId) as Array<Record<string, unknown>>;
  const map = new Map<string, Record<string, unknown>>();
  for (const row of rows) {
    const key = `${String(row.from_symbol_key)}|${String(row.to_symbol_key ?? row.to_ref ?? '')}|${String(row.relation)}`;
    map.set(key, row);
  }
  return [...map.values()];
}

function detectCycles(edges: Array<Record<string, unknown>>): string[][] {
  const out = new Map<string, string[]>();
  for (const edge of edges) {
    if (edge.resolution_status !== 'resolved') continue;
    const from = typeof edge.from_file === 'string' ? edge.from_file : null;
    const to = typeof edge.to_file === 'string' ? edge.to_file : null;
    if (!from || !to) continue;
    const list = out.get(from) ?? [];
    if (!list.includes(to)) list.push(to);
    out.set(from, list);
  }
  const cycles: string[][] = [];
  const seen = new Set<string>();
  const dfs = (start: string, current: string, path: string[], active: Set<string>): void => {
    if (cycles.length >= 10) return;
    for (const next of out.get(current) ?? []) {
      if (next === start) {
        const key = [...path, start].join(' -> ');
        if (!seen.has(key)) {
          seen.add(key);
          cycles.push([...path, start]);
        }
        continue;
      }
      if (active.has(next) || path.length >= 7) continue;
      active.add(next);
      dfs(start, next, [...path, next], active);
      active.delete(next);
    }
  };
  for (const start of out.keys()) {
    if (cycles.length >= 10) break;
    dfs(start, start, [start], new Set([start]));
  }
  return cycles;
}

export async function mergePreviewSnapshots(args: {
  db: DatabaseSync;
  knowledge: KnowledgeService;
  projectId: number;
  target: { workspaceId: string; snapshot: SnapshotRow; root: string };
  source: { workspaceId: string; snapshot: SnapshotRow; root: string };
}): Promise<{
  mergedRisks: Array<{
    kind: 'cycle' | 'contract' | 'module-conflict' | 'api-break';
    severity: 'warning' | 'error' | 'critical';
    description: string;
    evidenceRefs: string[];
    confidence: number;
  }>;
  truncated: boolean;
  warnings: string[];
}> {
  const { db, knowledge, projectId, target, source } = args;
  const risks: Array<{
    kind: 'cycle' | 'contract' | 'module-conflict' | 'api-break';
    severity: 'warning' | 'error' | 'critical';
    description: string;
    evidenceRefs: string[];
    confidence: number;
  }> = [];
  const warnings: string[] = [];
  const base = db
    .prepare(
      `SELECT s.snapshot_id FROM active_snapshots a JOIN index_snapshots s ON s.snapshot_id = a.snapshot_id WHERE a.workspace_id = 'baseline'`,
    )
    .get() as { snapshot_id?: string } | undefined;
  if (base?.snapshot_id) {
    const baseFiles = filesOf(db, base.snapshot_id);
    const targetFiles = filesOf(db, target.snapshot.snapshot_id);
    const sourceFiles = filesOf(db, source.snapshot.snapshot_id);
    for (const [file, tRow] of targetFiles) {
      const bRow = baseFiles.get(file);
      const sRow = sourceFiles.get(file);
      if (!bRow || !sRow) continue;
      if (tRow.blob_hash !== bRow.blob_hash && sRow.blob_hash !== bRow.blob_hash && tRow.blob_hash !== sRow.blob_hash) {
        risks.push({
          kind: 'module-conflict',
          severity: 'error',
          description: `file modified differently on both sides: ${file}`,
          evidenceRefs: [`file:${file}`],
          confidence: 1,
        });
      }
    }
    const baseSyms = symbolsOf(db, base.snapshot_id);
    const targetSyms = symbolsOf(db, target.snapshot.snapshot_id);
    const sourceSyms = symbolsOf(db, source.snapshot.snapshot_id);
    for (const [key, tRow] of targetSyms) {
      const bRow = baseSyms.get(key);
      const sRow = sourceSyms.get(key);
      if (!bRow || !sRow) continue;
      if (
        tRow.signature !== bRow.signature &&
        sRow.signature !== bRow.signature &&
        tRow.signature !== sRow.signature
      ) {
        risks.push({
          kind: 'api-break',
          severity: 'error',
          description: `symbol signature changed differently on both sides: ${String(tRow.name)} (${String(tRow.file)})`,
          evidenceRefs: [`symbol:${key}`],
          confidence: 0.9,
        });
      }
    }
  } else {
    warnings.push('baseline-snapshot-unavailable');
  }

  const mergedEdges = mergeEdges(db, target.snapshot.snapshot_id, source.snapshot.snapshot_id);
  const cycles = detectCycles(mergedEdges);
  for (const cycle of cycles) {
    risks.push({
      kind: 'cycle',
      severity: 'warning',
      description: `possible cycle after merge: ${cycle.join(' -> ')}`,
      evidenceRefs: cycle.map((f) => `file:${f}`),
      confidence: 0.8,
    });
  }

  const mergedFiles = mergeFileRows(db, target.snapshot.snapshot_id, source.snapshot.snapshot_id);
  const mergedSymbols = mergeSymbolRows(db, target.snapshot.snapshot_id, source.snapshot.snapshot_id);
  const targetFacts = loadRuleFacts(db, projectId, target.root, target.snapshot.snapshot_id);
  const facts: RuleFacts = {
    projectId,
    snapshotId: target.snapshot.snapshot_id,
    projectRoot: target.root,
    files: mergedFiles.map((f) => ({
      file: f.file_path,
      language: null,
      status: 'present',
      blobHash: f.blob_hash,
      sizeBytes: 0,
      lineCount: null,
      symbolCount: mergedSymbols.filter((s) => s.file_path === f.file_path).length,
    })) as SnapshotFactFile[],
    edges: mergedEdges.map((e) => ({
      edgeKey: String(e.edge_key),
      fromFile: typeof e.from_file === 'string' ? e.from_file : '',
      fromSymbolKey: String(e.from_symbol_key),
      toFile: typeof e.to_file === 'string' ? e.to_file : null,
      toRef: typeof e.to_ref === 'string' ? e.to_ref : null,
      relation: String(e.relation),
      typeOnly: Number(e.type_only) === 1,
      reExport: Number(e.re_export) === 1,
      resolutionStatus: String(e.resolution_status),
      analysisLevel: null,
      origin: String(e.origin),
      evidenceKey: typeof e.evidence_id === 'string' ? e.evidence_id : null,
      location: null,
      metadata: null,
    })) as SnapshotFactEdge[],
    readSource: async (file: string) => {
      const [targetContent, sourceContent] = await Promise.all([
        targetFacts.readSource(file),
        loadRuleFacts(db, projectId, source.root, source.snapshot.snapshot_id).readSource(file),
      ]);
      return targetContent ?? sourceContent;
    },
    symbolsForFile: (file: string) =>
      mergedSymbols.filter((s) => s.file_path === file).map((s) => String(s.stable_symbol_key)),
  };
  const rules = (await knowledge.listRules({ status: 'approved' })).items;
  for (const rule of rules) {
    if (rule.mode !== 'deterministic') continue;
    const evaluation = await evaluateRule(rule, facts);
    for (const finding of evaluation.findings) {
      risks.push({
        kind: 'contract',
        severity: rule.severity === 'critical' ? 'critical' : rule.severity === 'error' ? 'error' : 'warning',
        description: `${rule.id}: ${finding.message}`,
        evidenceRefs: finding.evidenceKeys,
        confidence: 0.85,
      });
    }
  }
  const contracts = (await knowledge.listContracts('approved')).items;
  const modules = (await knowledge.listModules('approved')).items;
  for (const contract of contracts) {
    if (contract.spec.kind !== 'forbidden-dependencies' && contract.spec.kind !== 'allowed-dependencies') continue;
    const from = contract.spec.from;
    const to = contract.spec.kind === 'forbidden-dependencies' ? contract.spec.to : [];
    if (!Array.isArray(to)) continue;
    for (const edge of facts.edges) {
      if (edge.resolutionStatus !== 'resolved' || !edge.toFile) continue;
      const fromMod = moduleFor(edge.fromFile, modules);
      const toMod = moduleFor(edge.toFile, modules);
      if (!fromMod || fromMod.id !== from || !toMod) continue;
      const forbidden =
        contract.spec.kind === 'forbidden-dependencies'
          ? to.includes(toMod.id) || to.includes(edge.toRef ?? '')
          : false;
      if (forbidden) {
        risks.push({
          kind: 'contract',
          severity: 'error',
          description: `${contract.id}: edge ${edge.fromFile} -> ${edge.toFile} crosses forbidden boundary`,
          evidenceRefs: edge.evidenceKey ? [edge.evidenceKey] : [],
          confidence: 0.9,
        });
      }
    }
  }
  risks.sort((a, b) => b.severity.localeCompare(a.severity) || a.description.localeCompare(b.description));
  return { mergedRisks: risks.slice(0, 200), truncated: risks.length > 200, warnings };
}

function knowledgeStaleness(
  projectRoot: string | undefined,
  knowledge: { modules: ArchitectureModule[]; rules: ArchitectureRule[] },
): { value: number; evidenceRefs: string[]; reason: string; status: 'ok' | 'warning' } {
  const staleItems = new Set<string>();
  const failedRefs: string[] = [];
  let checked = 0;
  if (projectRoot) {
    for (const item of [...knowledge.modules, ...knowledge.rules]) {
      for (const docRef of item.docRefs) {
        checked += 1;
        const result = checkDocRef(projectRoot, docRef);
        if (!result.ok) {
          staleItems.add(item.id);
          failedRefs.push(`${item.id}:${docRef.file}#${docRef.section ?? docRef.line ?? ''}:${result.reason ?? 'invalid'}`);
        }
      }
    }
  }
  return {
    value: staleItems.size,
    evidenceRefs: failedRefs.slice(0, 50),
    status: staleItems.size > 0 ? 'warning' : 'ok',
    reason:
      checked === 0
        ? 'no approved knowledge docRefs to validate'
        : staleItems.size > 0
          ? `${staleItems.size} approved knowledge items have unresolved docRefs (${checked} refs checked)`
          : `${checked} approved knowledge docRefs resolved`,
  };
}

export function healthMetrics(
  db: DatabaseSync,
  snapshotId: string | null,
  knowledge: {
    modules: ArchitectureModule[];
    rules: ArchitectureRule[];
    contracts: ArchitectureContract[];
  },
  projectRoot?: string,
): Array<Record<string, unknown>> {
  const base = { formulaVersion: 'wai-health-v1' };
  const staleness = knowledgeStaleness(projectRoot, knowledge);
  if (!snapshotId) {
    return [
      { ...base, id: 'forbidden-dependency', value: null, status: 'na', evidenceRefs: [], reason: 'no active snapshot' },
      { ...base, id: 'circular-dependency', value: null, status: 'na', evidenceRefs: [], reason: 'no active snapshot' },
      { ...base, id: 'contract-violation', value: null, status: 'na', evidenceRefs: [], reason: 'no active snapshot' },
      { ...base, id: 'module-coupling', value: null, status: 'na', evidenceRefs: [], reason: 'no active snapshot' },
      {
        ...base,
        id: 'knowledge-staleness',
        value: staleness.value,
        unit: 'items',
        status: staleness.status === 'warning' ? 'warning' : 'na',
        evidenceRefs: staleness.evidenceRefs,
        reason: staleness.status === 'warning' ? staleness.reason : 'no active snapshot',
      },
      { ...base, id: 'architecture-drift', value: null, status: 'na', evidenceRefs: [], reason: 'no active snapshot' },
    ];
  }
  const edges = db
    .prepare(
      `SELECT e.from_symbol_key, e.to_symbol_key, e.to_ref, e.relation, e.resolution_status, e.evidence_id,
              fs.file_path AS from_file, ts.file_path AS to_file
       FROM edges e LEFT JOIN symbols fs ON fs.snapshot_id = e.snapshot_id AND fs.stable_symbol_key = e.from_symbol_key
       LEFT JOIN symbols ts ON ts.snapshot_id = e.snapshot_id AND ts.stable_symbol_key = e.to_symbol_key
       WHERE e.snapshot_id = ?`,
    )
    .all(snapshotId) as Array<Record<string, unknown>>;
  const modules = knowledge.modules;
  let forbidden = 0;
  const forbiddenEvidence: string[] = [];
  const unresolvedEvidence: string[] = [];
  const boundaries = new Map<string, number>();
  const couplingEvidence = new Map<string, string[]>();
  for (const edge of edges) {
    const fromFile = typeof edge.from_file === 'string' ? edge.from_file : null;
    const toFile = typeof edge.to_file === 'string' ? edge.to_file : null;
    if (!fromFile) continue;
    if (edge.resolution_status !== 'resolved' && unresolvedEvidence.length < 50) {
      const toRef = typeof edge.to_ref === 'string' ? edge.to_ref : null;
      unresolvedEvidence.push(`${fromFile} -> ${toFile ?? toRef ?? '?'} (${String(edge.relation)})`);
    }
    const fromMod = moduleFor(fromFile, modules);
    const toMod = toFile ? moduleFor(toFile, modules) : null;
    if (fromMod && toMod && fromMod.id !== toMod.id) {
      boundaries.set(fromMod.id, (boundaries.get(fromMod.id) ?? 0) + 1);
      const list = couplingEvidence.get(fromMod.id) ?? [];
      if (list.length < 50) list.push(`${fromFile} -> ${toFile}`);
      couplingEvidence.set(fromMod.id, list);
      if (fromMod.forbiddenDependencies.includes(toMod.id)) {
        forbidden += 1;
        if (typeof edge.evidence_id === 'string') forbiddenEvidence.push(edge.evidence_id);
      }
    }
  }
  const cycles = detectCycles(edges);
  const contractViolations = forbidden;
  let topModule: string | null = null;
  for (const [id, count] of boundaries) {
    if (topModule === null || count > (boundaries.get(topModule) ?? 0)) topModule = id;
  }
  const maxCoupling = Math.max(0, ...boundaries.values());
  const unresolved = edges.filter((e) => e.resolution_status !== 'resolved').length;
  const totalEdges = edges.length;
  const unresolvedRatio = totalEdges > 0 ? Number((unresolved / totalEdges).toFixed(4)) : null;
  return [
    {
      ...base,
      id: 'forbidden-dependency',
      value: forbidden,
      unit: 'edges',
      status: forbidden > 0 ? 'error' : 'ok',
      evidenceRefs: forbiddenEvidence.slice(0, 50),
      ...(modules.length === 0 ? { reason: 'no approved modules; measured against module forbiddenDependencies only' } : {}),
    },
    {
      ...base,
      id: 'circular-dependency',
      value: cycles.length,
      unit: 'cycles',
      status: cycles.length > 0 ? 'warning' : 'ok',
      evidenceRefs: cycles.slice(0, 10).map((c) => c.join(' -> ')),
      reason: 'detected across resolved file import edges (bounded DFS)',
    },
    {
      ...base,
      id: 'contract-violation',
      value: contractViolations,
      unit: 'violations',
      status: contractViolations > 0 ? 'error' : 'ok',
      evidenceRefs: forbiddenEvidence.slice(0, 50),
    },
    {
      ...base,
      id: 'module-coupling',
      value: boundaries.size === 0 ? 0 : maxCoupling,
      unit: 'cross-module edges',
      status: maxCoupling > 20 ? 'warning' : 'ok',
      evidenceRefs: topModule ? (couplingEvidence.get(topModule) ?? []) : [],
      reason: `max cross-module edge count per module${topModule ? ` (${topModule})` : ''}`,
    },
    {
      ...base,
      id: 'api-instability',
      value: null,
      status: 'na',
      evidenceRefs: [],
      reason: 'no historical comparison baseline in this snapshot',
    },
    {
      ...base,
      id: 'test-health',
      value: null,
      status: 'na',
      evidenceRefs: [],
      reason: 'test execution evidence not collected',
    },
    {
      ...base,
      id: 'architecture-drift',
      value: unresolvedRatio,
      unit: 'ratio',
      status: unresolvedRatio === null ? 'na' : unresolvedRatio > 0.5 ? 'warning' : 'ok',
      evidenceRefs: unresolvedEvidence,
      reason: unresolvedRatio === null ? 'no edges' : 'unresolved edge ratio (proxy for architectural drift)',
    },
    {
      ...base,
      id: 'knowledge-staleness',
      value: staleness.value,
      unit: 'items',
      status: staleness.status,
      evidenceRefs: staleness.evidenceRefs,
      reason: staleness.reason,
    },
  ];
}
