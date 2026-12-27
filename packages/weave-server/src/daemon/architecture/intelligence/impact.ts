import type { DatabaseSync } from 'node:sqlite';
import type {
  AnalysisLevel,
  ArchitectureModule,
  ChangeImpactResult,
  ImpactLevel,
  ImpactNode,
  RuleSeverity,
} from '@weavecode/core';
import type { KnowledgeService } from '../knowledge/knowledge-service.js';
import { matchesAnyGlob } from '../knowledge/glob.js';
import type { SnapshotRow } from '../persistence/snapshot-store.js';
import { runArchitectureCheck, type CheckResponse } from '../rules/engine.js';
import {
  edgeLevel,
  isTestPath,
  loadEdgesFor,
  loadRuntimeEvidence,
  loadUnresolvedEdgesTargetingFiles,
  moduleForFile,
  normalizeRelPaths,
  parseDegraded,
  relevantRuntimeEvidence,
  semanticCoverageByLevel,
  testStem,
  type EdgeRow,
} from './common.js';

export interface StaticImpactInput {
  projectId?: unknown;
  workspaceId?: unknown;
  snapshotId?: unknown;
  files?: unknown;
  symbols?: unknown;
  baseCommit?: unknown;
  headCommit?: unknown;
  maxDepth?: unknown;
  includeTests?: unknown;
  includeDocs?: unknown;
  budgetChars?: unknown;
}

function emptyResult(projectId: number, workspaceId: string, snapshotId: string | null, indexed: boolean): ChangeImpactResult {
  return {
    projectId,
    workspaceId,
    snapshotId,
    status: indexed ? 'ready' : 'index-not-ready',
    direct: [],
    transitive: [],
    inferred: [],
    affectedModules: [],
    boundaryChanges: [],
    tests: [],
    ruleRisks: [],
    possibleCycles: [],
    runtimeEvidence: [],
    coverage: { snapshotFiles: 0, affectedFiles: 0, semanticCoverage: {}, degradedReasons: [] },
    warnings: [],
    recommendedVerification: [],
  };
}

export async function buildStaticImpact(args: {
  db: DatabaseSync;
  knowledge: KnowledgeService;
  snapshot: SnapshotRow | null;
  projectId: number;
  projectRoot: string;
  input: StaticImpactInput;
}): Promise<ChangeImpactResult> {
  const { db, knowledge, snapshot, projectId, projectRoot, input } = args;
  const workspaceId = typeof input.workspaceId === 'string' ? input.workspaceId : 'baseline';
  const files = normalizeRelPaths(Array.isArray(input.files) ? input.files : []);
  const symbols = Array.isArray(input.symbols)
    ? input.symbols.filter((x): x is string => typeof x === 'string' && x.trim() !== '')
    : [];
  const maxDepthRaw = Number(input.maxDepth ?? 3);
  const maxDepth = Math.max(1, Math.min(Number.isInteger(maxDepthRaw) ? maxDepthRaw : 3, 6));
  const includeTests = input.includeTests !== false;
  const budgetChars = Math.max(1000, Math.min(Number(input.budgetChars ?? 12_000) || 12_000, 24_000));
  if (!snapshot) {
    return { ...emptyResult(projectId, workspaceId, null, false), warnings: ['index-not-ready'] };
  }

  const presentFiles = new Set(
    (
      db
        .prepare("SELECT file_path FROM snapshot_files WHERE snapshot_id = ? AND file_status = 'present'")
        .all(snapshot.snapshot_id) as Array<{ file_path: string }>
    ).map((r) => r.file_path),
  );
  type ImpactSymbol = {
    stable_symbol_key: string;
    file_path: string;
    name: string;
    qualified_name: string | null;
    kind: string;
    analysis_level: string;
  };
  const symbolByKey = new Map<string, ImpactSymbol>();
  const addSymbol = (row: ImpactSymbol): ImpactSymbol => {
    if (!symbolByKey.has(row.stable_symbol_key)) symbolByKey.set(row.stable_symbol_key, row);
    return row;
  };
  const modules = (await knowledge.listModules('approved')).items;

  const warnings: string[] = [];
  const unknownFiles = files.filter((f) => !presentFiles.has(f));
  if (unknownFiles.length > 0) warnings.push(`files-not-indexed:${unknownFiles.slice(0, 5).join(',')}`);

  const directMap = new Map<string, ImpactNode>();
  const transitiveMap = new Map<string, ImpactNode>();
  const inferredMap = new Map<string, ImpactNode>();
  const addNode = (map: Map<string, ImpactNode>, node: ImpactNode): void => {
    const existing = map.get(node.ref);
    if (!existing) {
      map.set(node.ref, node);
      return;
    }
    if (node.via && !existing.via) existing.via = node.via;
    existing.evidenceKeys = [...new Set([...existing.evidenceKeys, ...node.evidenceKeys])].slice(0, 20);
  };
  const fileLevel = new Map<string, AnalysisLevel>();
  const inputFileSet = new Set(files.filter((f) => presentFiles.has(f)));
  const inputSymbolSet = new Set<string>();
  const symbolRowsForToken = (token: string): ImpactSymbol[] =>
    (
      db
        .prepare(
          `SELECT stable_symbol_key, file_path, name, qualified_name, kind, analysis_level
             FROM symbols
            WHERE snapshot_id = ? AND (stable_symbol_key = ? OR name = ? OR qualified_name = ?)
            ORDER BY file_path ASC, start_line ASC`,
        )
        .all(snapshot.snapshot_id, token, token, token) as unknown as ImpactSymbol[]
    ).map(addSymbol);
  for (const token of symbols) {
    const rows = symbolRowsForToken(token);
    const exact = rows.find((s) => s.stable_symbol_key === token);
    if (exact) {
      inputSymbolSet.add(exact.stable_symbol_key);
      inputFileSet.add(exact.file_path);
      continue;
    }
    const byName = rows.filter((s) => s.name === token || s.qualified_name === token);
    const picked = byName.length === 1 ? byName[0] : null;
    if (picked) {
      inputSymbolSet.add(picked.stable_symbol_key);
      inputFileSet.add(picked.file_path);
      continue;
    }
    for (const candidate of byName.slice(0, 10)) {
      addNode(inferredMap, {
        ref: candidate.stable_symbol_key,
        kind: 'symbol',
        level: 'inferred',
        resolutionStatus: byName.length > 1 ? 'ambiguous' : 'partially-resolved',
        evidenceLevel: null,
        evidenceKeys: [],
        moduleId: moduleForFile(candidate.file_path, modules)?.id ?? null,
      });
    }
  }
  for (let i = 0; i < [...inputFileSet].length; i += 300) {
    const chunk = [...inputFileSet].slice(i, i + 300);
    const placeholders = chunk.map(() => '?').join(',');
    const rows = db
      .prepare(`SELECT file_path, analysis_level FROM symbols WHERE snapshot_id = ? AND file_path IN (${placeholders})`)
      .all(snapshot.snapshot_id, ...chunk) as Array<{ file_path: string; analysis_level: string }>;
    for (const row of rows) {
      if (row.analysis_level === 'syntax' || row.analysis_level === 'static-semantic' || row.analysis_level === 'build-aware' || row.analysis_level === 'runtime-evidence') {
        fileLevel.set(row.file_path, row.analysis_level as AnalysisLevel);
      }
    }
  }

  for (const file of inputFileSet) {
    addNode(directMap, {
      ref: file,
      kind: 'file',
      level: 'direct',
      resolutionStatus: 'resolved',
      evidenceLevel: fileLevel.get(file) ?? null,
      evidenceKeys: [],
      moduleId: moduleForFile(file, modules)?.id ?? null,
    });
  }
  for (const key of inputSymbolSet) {
    const sym = symbolByKey.get(key)!;
    addNode(directMap, {
      ref: key,
      kind: 'symbol',
      level: 'direct',
      resolutionStatus: 'resolved',
      evidenceLevel: sym.analysis_level as AnalysisLevel,
      evidenceKeys: [],
      moduleId: moduleForFile(sym.file_path, modules)?.id ?? null,
    });
  }

  const excludeDocumentation = input.includeDocs !== true;
  const inputFileList = [...inputFileSet];
  const directEdges = inputFileList.length === 0
    ? []
    : loadEdgesFor(db, snapshot.snapshot_id, {
        fromFiles: inputFileList,
        toFiles: inputFileList,
        excludeDocumentation,
        includeEvidenceLocation: false,
      });
  const nodeForEdgeSource = (edge: EdgeRow, level: ImpactLevel, via: string): ImpactNode | null => {
    if (!edge.from_file || !presentFiles.has(edge.from_file)) return null;
    return {
      ref: edge.from_file,
      kind: 'file',
      level,
      via,
      resolutionStatus: edge.resolution_status,
      evidenceLevel: edgeLevel(edge),
      evidenceKeys: edge.evidence_id ? [edge.evidence_id] : [],
      moduleId: moduleForFile(edge.from_file, modules)?.id ?? null,
    };
  };
  const nodeForEdgeTarget = (edge: EdgeRow, level: ImpactLevel, via: string): ImpactNode | null => {
    if (!edge.to_file || !presentFiles.has(edge.to_file)) return null;
    return {
      ref: edge.to_file,
      kind: 'file',
      level,
      via,
      resolutionStatus: edge.resolution_status,
      evidenceLevel: edgeLevel(edge),
      evidenceKeys: edge.evidence_id ? [edge.evidence_id] : [],
      moduleId: moduleForFile(edge.to_file, modules)?.id ?? null,
    };
  };

  const touchesInput = (edge: EdgeRow): boolean =>
    (edge.from_file !== null && inputFileSet.has(edge.from_file)) ||
    (edge.to_file !== null && (inputFileSet.has(edge.to_file) || [...inputSymbolSet].some((k) => symbolByKey.get(k)?.file_path === edge.to_file)));

  for (const edge of directEdges) {
    if (edge.resolution_status === 'resolved') {
      if (touchesInput(edge)) {
        const source = nodeForEdgeSource(edge, 'direct', `${edge.from_file} -> ${edge.to_file ?? edge.to_ref ?? '?'}`);
        if (source && !directMap.has(source.ref)) addNode(directMap, source);
        const target = nodeForEdgeTarget(edge, 'direct', `${edge.from_file} -> ${edge.to_file}`);
        if (target && !directMap.has(target.ref)) addNode(directMap, target);
      }
    } else if (touchesInput(edge)) {
      const other = nodeForEdgeSource(edge, 'inferred', `${edge.from_file} -${edge.relation}-> ${edge.to_ref ?? edge.to_file ?? '?'}`) ??
        nodeForEdgeTarget(edge, 'inferred', `${edge.from_file ?? '?'} -${edge.relation}-> ${edge.to_file}`);
      if (other) addNode(inferredMap, other);
    }
  }

  const inputSymbolNames = new Set([...inputSymbolSet].map((k) => symbolByKey.get(k)?.name).filter((x): x is string => Boolean(x)));
  for (const name of inputSymbolNames) {
    if (inferredMap.size >= 80) break;
    const rows = db
      .prepare(
        `SELECT stable_symbol_key, file_path, name, qualified_name, kind, analysis_level
           FROM symbols WHERE snapshot_id = ? AND name = ? ORDER BY file_path ASC, start_line ASC LIMIT 20`,
      )
      .all(snapshot.snapshot_id, name) as unknown as ImpactSymbol[];
    for (const sym of rows) {
      if (inferredMap.size >= 80) break;
      if (inputSymbolSet.has(sym.stable_symbol_key) || inputFileSet.has(sym.file_path)) continue;
      addSymbol(sym);
      addNode(inferredMap, {
        ref: sym.stable_symbol_key,
        kind: 'symbol',
        level: 'inferred',
        resolutionStatus: 'partially-resolved',
        evidenceLevel: sym.analysis_level as AnalysisLevel,
        evidenceKeys: [],
        moduleId: moduleForFile(sym.file_path, modules)?.id ?? null,
      });
    }
  }
  for (const edge of loadUnresolvedEdgesTargetingFiles(db, snapshot.snapshot_id, inputFileList, excludeDocumentation)) {
    if (!edge.to_ref) continue;
    const source = nodeForEdgeSource(edge, 'inferred', `${edge.from_file} -${edge.relation}-> ${edge.to_ref}`);
    if (source) addNode(inferredMap, source);
  }

  // Transitive propagation follows resolved incoming edges (who depends on affected files).
  const affectedDirectFiles = new Set<string>(inputFileSet);
  for (const node of directMap.values()) {
    if (node.kind === 'file') affectedDirectFiles.add(node.ref);
    if (node.kind === 'symbol') {
      const sym = symbolByKey.get(node.ref);
      if (sym) affectedDirectFiles.add(sym.file_path);
    }
  }
  let frontier = new Map<string, string[]>();
  for (const file of affectedDirectFiles) frontier.set(file, [file]);
  const visitedTransitive = new Set<string>(affectedDirectFiles);
  for (let depth = 0; depth < maxDepth && frontier.size > 0; depth += 1) {
    const incoming = loadEdgesFor(db, snapshot.snapshot_id, {
      toFiles: [...frontier.keys()],
      excludeDocumentation,
      includeEvidenceLocation: false,
    }).filter((edge) => edge.resolution_status === 'resolved' && edge.to_file && edge.from_file);
    const next = new Map<string, string[]>();
    for (const edge of incoming) {
      const currentPath = frontier.get(edge.to_file!);
      if (!currentPath) continue;
      const dep = edge.from_file!;
      if (affectedDirectFiles.has(dep)) continue;
      const nextPath = [...currentPath, dep];
      const existing = transitiveMap.get(dep);
      if (existing) {
        if ((existing.via?.split(' <- ').length ?? 99) > nextPath.length) existing.via = nextPath.join(' <- ');
        continue;
      }
      addNode(transitiveMap, {
        ref: dep,
        kind: 'file',
        level: 'transitive',
        via: nextPath.join(' <- '),
        resolutionStatus: 'resolved',
        evidenceLevel: edgeLevel(edge),
        evidenceKeys: edge.evidence_id ? [edge.evidence_id] : [],
        moduleId: moduleForFile(dep, modules)?.id ?? null,
      });
      if (!visitedTransitive.has(dep)) {
        visitedTransitive.add(dep);
        next.set(dep, nextPath);
      }
    }
    frontier = next;
  }

  const affectedFiles = new Set<string>([...affectedDirectFiles, ...[...transitiveMap.values()].map((n) => n.ref)]);
  const tests: ImpactNode[] = [];
  const testAdded = new Set<string>();
  if (includeTests) {
    const directTargetSet = new Set(affectedDirectFiles);
    const resolvedIntoAffected = affectedFiles.size === 0
      ? []
      : loadEdgesFor(db, snapshot.snapshot_id, {
        toFiles: [...affectedFiles],
        excludeDocumentation,
        includeEvidenceLocation: false,
      });
    for (const edge of resolvedIntoAffected) {
      if (edge.resolution_status !== 'resolved' || !edge.from_file || !edge.to_file) continue;
      if (!isTestPath(edge.from_file) || !affectedFiles.has(edge.to_file)) continue;
      if (testAdded.has(edge.from_file)) continue;
      testAdded.add(edge.from_file);
      const level: ImpactLevel = directTargetSet.has(edge.to_file) ? 'direct' : 'transitive';
      tests.push({
        ref: edge.from_file,
        kind: 'test',
        level,
        via: `${edge.from_file} -> ${edge.to_file}`,
        resolutionStatus: 'resolved',
        evidenceLevel: edgeLevel(edge),
        evidenceKeys: edge.evidence_id ? [edge.evidence_id] : [],
        moduleId: moduleForFile(edge.from_file, modules)?.id ?? null,
      });
    }
    const stems = new Set([...affectedFiles].map((f) => f.replace(/\.[^./]+$/, '')));
    for (const file of presentFiles) {
      if (!isTestPath(file) || testAdded.has(file)) continue;
      if (!stems.has(testStem(file))) continue;
      testAdded.add(file);
      const level: ImpactLevel = file.includes('__tests__') || file.endsWith('.test.ts') || file.endsWith('.spec.ts') ? 'inferred' : 'inferred';
      const node: ImpactNode = {
        ref: file,
        kind: 'test',
        level,
        via: 'path-convention',
        resolutionStatus: 'partially-resolved',
        evidenceLevel: 'syntax',
        evidenceKeys: [],
        moduleId: moduleForFile(file, modules)?.id ?? null,
      };
      tests.push(node);
      addNode(inferredMap, { ...node, kind: 'file' });
    }
  }

  const affectedModules = modules
    .map((module: ArchitectureModule) => {
      const belongs = (node: ImpactNode): boolean => {
        const file = node.kind === 'file' || node.kind === 'test'
          ? node.ref
          : symbolByKey.get(node.ref)?.file_path ?? null;
        return file !== null && matchesAnyGlob(file, module.includedPaths) && !matchesAnyGlob(file, module.excludedPaths);
      };
      return {
        moduleId: module.id,
        name: module.name,
        status: module.status,
        directCount: [...directMap.values()].filter(belongs).length,
        transitiveCount: [...transitiveMap.values()].filter(belongs).length,
      };
    })
    .filter((m) => m.directCount > 0 || m.transitiveCount > 0)
    .sort((a, b) => b.directCount - a.directCount || b.transitiveCount - a.transitiveCount || a.moduleId.localeCompare(b.moduleId));

  const runtimeEvidence = relevantRuntimeEvidence(
    loadRuntimeEvidence(db, snapshot.snapshot_id),
    new Set([
      ...affectedFiles,
      ...files,
      ...affectedModules.flatMap((m) => [m.moduleId, `module:${m.moduleId}`, `mod:${m.moduleId}`, m.name]),
      ...[...affectedFiles].map((file) => `file:${file}`),
      ...symbols.flatMap((symbol) => [symbol, `symbol:${symbol}`]),
    ]),
  );

  const boundaryChanges: ChangeImpactResult['boundaryChanges'] = [];
  const boundaryEdges = affectedFiles.size === 0 || modules.length === 0
    ? []
    : loadEdgesFor(db, snapshot.snapshot_id, {
        fromFiles: [...affectedFiles],
        toFiles: [...affectedFiles],
        excludeDocumentation,
        includeEvidenceLocation: false,
      });
  for (const edge of boundaryEdges) {
    if (edge.resolution_status !== 'resolved' || !edge.from_file || !edge.to_file) continue;
    if (!affectedFiles.has(edge.from_file) && !affectedFiles.has(edge.to_file)) continue;
    const fromModule = moduleForFile(edge.from_file, modules);
    const toModule = moduleForFile(edge.to_file, modules);
    if (!fromModule || !toModule || fromModule.id === toModule.id) continue;
    const isDirect = directMap.has(edge.from_file) || directMap.has(edge.to_file);
    boundaryChanges.push({
      moduleId: fromModule.id,
      from: edge.from_file,
      to: edge.to_file,
      relation: edge.relation,
      level: isDirect ? 'direct' : 'transitive',
    });
    if (boundaryChanges.length >= 100) break;
  }

  let ruleRisks: ChangeImpactResult['ruleRisks'] = [];
  try {
    const check: CheckResponse = await runArchitectureCheck(
      knowledge,
      db,
      projectId,
      projectRoot,
      snapshot.snapshot_id,
      { workspaceId, scope: { files: [...affectedFiles].slice(0, 200) }, includeObservations: true },
    );
    const byRule = new Map<string, ChangeImpactResult['ruleRisks'][number]>();
    for (const v of check.violations) {
      byRule.set(v.ruleId, {
        ruleId: v.ruleId,
        state: 'violation',
        severity: v.severity as RuleSeverity,
        evidenceKeys: v.evidenceKeys,
        message: v.message,
      });
    }
    for (const v of check.observations) {
      if (!byRule.has(v.ruleId)) {
        byRule.set(v.ruleId, {
          ruleId: v.ruleId,
          state: 'at-risk',
          severity: v.severity as RuleSeverity,
          evidenceKeys: v.evidenceKeys,
          message: v.message,
        });
      }
    }
    for (const ins of check.insufficientEvidence) {
      if (!byRule.has(ins.ruleId)) {
        byRule.set(ins.ruleId, {
          ruleId: ins.ruleId,
          state: 'insufficient-evidence',
          evidenceKeys: ins.candidates.flatMap((c) => c.evidenceKeys).slice(0, 10),
          message: ins.candidates[0]?.why,
        });
      }
    }
    for (const sup of check.suppressedByException) {
      if (!byRule.has(sup.ruleId)) {
        byRule.set(sup.ruleId, {
          ruleId: sup.ruleId,
          state: 'suppressed-by-exception',
          evidenceKeys: [],
          message: `exception ${sup.exceptionId}`,
        });
      }
    }
    ruleRisks = [...byRule.values()].sort((a, b) => a.ruleId.localeCompare(b.ruleId));
  } catch {
    warnings.push('rule-check-unavailable');
  }

  const possibleCycles: ChangeImpactResult['possibleCycles'] = [];
  const resolvedOut = new Map<string, string[]>();
  let cycleFrontier = new Set<string>(affectedFiles);
  const cycleLoaded = new Set<string>(affectedFiles);
  for (let depth = 0; depth <= maxDepth && cycleFrontier.size > 0; depth += 1) {
    const outgoing = loadEdgesFor(db, snapshot.snapshot_id, {
      fromFiles: [...cycleFrontier],
      excludeDocumentation,
      includeEvidenceLocation: false,
    });
    const nextFrontier = new Set<string>();
    for (const edge of outgoing) {
      if (edge.resolution_status !== 'resolved' || !edge.from_file || !edge.to_file) continue;
      const list = resolvedOut.get(edge.from_file) ?? [];
      if (!list.includes(edge.to_file)) list.push(edge.to_file);
      resolvedOut.set(edge.from_file, list);
      if (!cycleLoaded.has(edge.to_file)) {
        cycleLoaded.add(edge.to_file);
        nextFrontier.add(edge.to_file);
      }
    }
    cycleFrontier = nextFrontier;
  }
  const cycleSeen = new Set<string>();
  const dfs = (start: string, current: string, path: string[], seen: Set<string>): void => {
    if (possibleCycles.length >= 5) return;
    for (const next of resolvedOut.get(current) ?? []) {
      if (next === start) {
        const cycle = [...path, start];
        const key = cycle.join(' -> ');
        if (!cycleSeen.has(key)) {
          cycleSeen.add(key);
          possibleCycles.push({
            path: cycle,
            level: cycle.every((node) => directMap.has(node)) ? 'direct' : 'transitive',
          });
        }
        continue;
      }
      if (seen.has(next) || path.length >= maxDepth + 1) continue;
      seen.add(next);
      dfs(start, next, [...path, next], seen);
      seen.delete(next);
    }
  };
  for (const file of affectedFiles) {
    if (possibleCycles.length >= 5) break;
    dfs(file, file, [file], new Set([file]));
  }

  const coverage = {
    snapshotFiles: presentFiles.size,
    affectedFiles: [...affectedFiles].filter((f) => presentFiles.has(f)).length,
    semanticCoverage: semanticCoverageByLevel(db, snapshot.snapshot_id),
    degradedReasons: parseDegraded(snapshot),
  };
  const recommendedVerification: string[] = [];
  if (tests.length > 0) recommendedVerification.push(`run tests: ${tests.slice(0, 8).map((t) => t.ref).join(', ')}`);
  if (ruleRisks.length > 0) recommendedVerification.push(`inspect rules: ${ruleRisks.slice(0, 8).map((r) => r.ruleId).join(', ')}`);
  if (boundaryChanges.length > 0) recommendedVerification.push('review cross-module boundary changes');
  if (inferredMap.size > 0) recommendedVerification.push('confirm inferred candidates');
  const result: ChangeImpactResult = {
    projectId,
    workspaceId,
    snapshotId: snapshot.snapshot_id,
    status: snapshot.status === 'partial' ? 'partial' : 'ready',
    direct: [...directMap.values()],
    transitive: [...transitiveMap.values()],
    inferred: [...inferredMap.values()],
    affectedModules,
    boundaryChanges,
    tests,
    ruleRisks,
    possibleCycles,
    runtimeEvidence,
    coverage,
    warnings,
    recommendedVerification,
  };
  return applyBudget(result, budgetChars);
}

function applyBudget(result: ChangeImpactResult, budgetChars: number): ChangeImpactResult {
  let truncated = false;
  const measure = (): number => JSON.stringify(result).length;
  const reduce = (list: unknown[], label: string): void => {
    while (measure() > budgetChars && list.length > 0) {
      list.pop();
      truncated = true;
    }
    if (truncated && !result.warnings.includes('budget-truncated')) result.warnings.push(label);
  };
  if (measure() > budgetChars) reduce(result.runtimeEvidence as unknown[], 'runtime-evidence-truncated');
  if (measure() > budgetChars) {
    reduce(result.inferred as unknown[], 'inferred-truncated');
  }
  if (measure() > budgetChars) reduce(result.transitive as unknown[], 'transitive-truncated');
  if (measure() > budgetChars) reduce(result.boundaryChanges as unknown[], 'boundary-changes-truncated');
  if (measure() > budgetChars) reduce(result.tests as unknown[], 'tests-truncated');
  if (measure() > budgetChars) reduce(result.direct as unknown[], 'direct-truncated');
  if (truncated && !result.warnings.includes('budget-truncated')) result.warnings.push('budget-truncated');
  return result;
}
