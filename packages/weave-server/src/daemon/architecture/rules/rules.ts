import { HARNESS_NAMES, type ArchitectureRule, type DeterministicCondition } from '@weavecode/core';
import { matchesAnyGlob, matchesGlob } from '../knowledge/glob.js';
import { evidenceLevelSufficient } from './evidence-grade.js';
import type { RuleFacts, SnapshotFactEdge } from './facts.js';

export interface RuleViolationDraft {
  ruleId: string;
  subjectRef: string;
  objectRef?: string;
  location?: { file: string; line?: number; column?: number };
  evidenceKeys: string[];
  message: string;
  files: string[];
  symbols: string[];
}

export interface RuleEvaluation {
  status: 'not-applicable' | 'insufficient-evidence' | 'hit';
  findings: RuleViolationDraft[];
  insufficient: Array<{ subjectRef: string; why: string; evidenceKeys: string[] }>;
  haveEvidenceLevels: string[];
  hasFacts: boolean;
}

function locationOf(edge: SnapshotFactEdge): { file: string; line?: number; column?: number } {
  if (edge.location) {
    const m = edge.location.match(/^(.*):(\d+):(\d+)$/);
    if (m) return { file: m[1]!, line: Number(m[2]), column: Number(m[3]) };
    return { file: edge.location };
  }
  return { file: edge.fromFile };
}

function packageDir(pkg: string): string {
  const short = pkg.includes('/') ? pkg.slice(pkg.indexOf('/') + 1) : pkg;
  return `packages/weave-${short}/`;
}

function targetMatches(target: string, edge: SnapshotFactEdge): boolean {
  const ref = edge.toRef ?? '';
  if (ref === target || ref.startsWith(`${target}/`)) return true;
  if (target.includes('*')) {
    if (edge.toFile && matchesGlob(edge.toFile, target)) return true;
    if (matchesGlob(ref, target)) return true;
  }
  if (target.startsWith('packages/') && edge.toFile && edge.toFile.startsWith(target.replace(/\*+$/, ''))) {
    return true;
  }
  if (target.startsWith('@') && edge.toFile && edge.toFile.startsWith(packageDir(target))) return true;
  return false;
}

function isImportEdge(edge: SnapshotFactEdge): boolean {
  return edge.relation === 'imports' || edge.relation === 'exports';
}

function baseEval(): RuleEvaluation {
  return { status: 'not-applicable', findings: [], insufficient: [], haveEvidenceLevels: [], hasFacts: false };
}

async function evalImportBoundary(
  rule: ArchitectureRule,
  condition: Extract<DeterministicCondition, { kind: 'import-boundary' }>,
  facts: RuleFacts,
): Promise<RuleEvaluation> {
  const out = baseEval();
  const candidates = facts.edges.filter(
    (e) =>
      isImportEdge(e) &&
      matchesAnyGlob(e.fromFile, condition.importers) &&
      !matchesAnyGlob(e.fromFile, condition.excludePathGlobs) &&
      condition.forbiddenTargets.some((t) => targetMatches(t, e)),
  );
  if (candidates.length === 0) return out;
  out.hasFacts = true;
  const levels = candidates.map((e) => e.analysisLevel);
  out.haveEvidenceLevels = [...new Set(levels.filter((l): l is NonNullable<typeof l> => Boolean(l)))];
  for (const edge of candidates) {
    const objectRef = edge.toRef ?? edge.toFile ?? undefined;
    const evidenceKeys = [edge.evidenceKey, edge.edgeKey].filter((x): x is string => Boolean(x));
    if (!evidenceLevelSufficient(edge.analysisLevel, rule.minimumEvidenceLevel)) {
      out.insufficient.push({
        subjectRef: `file:${edge.fromFile}`,
        why: `edge analysis level ${edge.analysisLevel ?? 'unknown'} < ${rule.minimumEvidenceLevel}`,
        evidenceKeys,
      });
      continue;
    }
    out.findings.push({
      ruleId: rule.id,
      subjectRef: `file:${edge.fromFile}`,
      objectRef,
      location: locationOf(edge),
      evidenceKeys,
      message: `${edge.fromFile} ${edge.relation} ${objectRef ?? 'forbidden target'}`,
      files: [edge.fromFile, ...(edge.toFile ? [edge.toFile] : [])],
      symbols: edge.fromSymbolKey ? [edge.fromSymbolKey] : [],
    });
  }
  if (out.findings.length > 0) out.status = 'hit';
  else if (out.insufficient.length > 0) out.status = 'insufficient-evidence';
  return out;
}

async function evalImportTypeOnly(
  rule: ArchitectureRule,
  condition: Extract<DeterministicCondition, { kind: 'import-type-only' }>,
  facts: RuleFacts,
): Promise<RuleEvaluation> {
  const out = baseEval();
  const candidates = facts.edges.filter(
    (e) =>
      isImportEdge(e) &&
      matchesAnyGlob(e.fromFile, condition.importers) &&
      !matchesAnyGlob(e.fromFile, condition.excludePathGlobs) &&
      condition.packages.some((pkg) => targetMatches(pkg, e)),
  );
  if (candidates.length === 0) return out;
  out.hasFacts = true;
  const levels = candidates.map((e) => e.analysisLevel);
  out.haveEvidenceLevels = [...new Set(levels.filter((l): l is NonNullable<typeof l> => Boolean(l)))];
  for (const edge of candidates) {
    const evidenceKeys = [edge.evidenceKey, edge.edgeKey].filter((x): x is string => Boolean(x));
    if (edge.metadata && edge.metadata.typeOnlyUnknown === true) {
      out.insufficient.push({
        subjectRef: `file:${edge.fromFile}`,
        why: 'typeOnly fact is unavailable for import',
        evidenceKeys,
      });
      continue;
    }
    if (!evidenceLevelSufficient(edge.analysisLevel, rule.minimumEvidenceLevel)) {
      out.insufficient.push({
        subjectRef: `file:${edge.fromFile}`,
        why: `edge analysis level ${edge.analysisLevel ?? 'unknown'} < ${rule.minimumEvidenceLevel}`,
        evidenceKeys,
      });
      continue;
    }
    if (edge.typeOnly) continue;
    out.findings.push({
      ruleId: rule.id,
      subjectRef: `file:${edge.fromFile}`,
      objectRef: edge.toRef ?? edge.toFile ?? undefined,
      location: locationOf(edge),
      evidenceKeys,
      message: `runtime import from ${edge.toRef ?? edge.toFile} in web code (use import type)`,
      files: [edge.fromFile, ...(edge.toFile ? [edge.toFile] : [])],
      symbols: edge.fromSymbolKey ? [edge.fromSymbolKey] : [],
    });
  }
  if (out.findings.length > 0) out.status = 'hit';
  else if (out.insufficient.length > 0) out.status = 'insufficient-evidence';
  return out;
}

async function scanFileName(
  rule: ArchitectureRule,
  facts: RuleFacts,
  pathGlobs: string[],
  excludePathGlobs: string[] | undefined,
  match: (line: string, lineNo: number) => string | null,
): Promise<RuleEvaluation> {
  const out = baseEval();
  const files = facts.files.filter(
    (f) => f.status === 'present' && matchesAnyGlob(f.file, pathGlobs) && !matchesAnyGlob(f.file, excludePathGlobs),
  );
  for (const meta of files) {
    const content = await facts.readSource(meta.file);
    if (content === null) continue;
    out.hasFacts = true;
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!;
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('*')) continue;
      const message = match(line, i + 1);
      if (!message) continue;
      const evidenceKey = `source:${meta.file}:${i + 1}`;
      out.haveEvidenceLevels = ['syntax'];
      if (!evidenceLevelSufficient('syntax', rule.minimumEvidenceLevel)) {
        out.insufficient.push({ subjectRef: `file:${meta.file}:${i + 1}`, why: 'source scan is syntax level', evidenceKeys: [evidenceKey] });
        continue;
      }
      out.findings.push({
        ruleId: rule.id,
        subjectRef: `file:${meta.file}:${i + 1}`,
        location: { file: meta.file, line: i + 1 },
        evidenceKeys: [evidenceKey],
        message,
        files: [meta.file],
        symbols: [],
      });
    }
  }
  if (out.findings.length > 0) out.status = 'hit';
  else if (out.insufficient.length > 0) out.status = 'insufficient-evidence';
  return out;
}

async function evalStringPattern(
  rule: ArchitectureRule,
  condition: Extract<DeterministicCondition, { kind: 'string-literal-pattern' }>,
  facts: RuleFacts,
): Promise<RuleEvaluation> {
  const regexes = condition.patterns.map((p) => new RegExp(p));
  const comparisonContexts = condition.contexts.includes('comparison');
  return scanFileName(rule, facts, condition.pathGlobs, condition.excludePathGlobs, (line) => {
    if (comparisonContexts && !/(?:===|!==|==|!=|\bcase\s|\.includes\s*\()/.test(line)) return null;
    const hit = regexes.find((re) => re.test(line));
    return hit ? `matched pattern ${hit.source}` : null;
  });
}

async function evalHarnessBranch(
  rule: ArchitectureRule,
  condition: Extract<DeterministicCondition, { kind: 'harness-branch' }>,
  facts: RuleFacts,
): Promise<RuleEvaluation> {
  const names = [...HARNESS_NAMES];
  const quoted = names.map((name) => ({ name, re: new RegExp(`['"\`]${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"\`]`) }));
  return scanFileName(rule, facts, condition.pathGlobs, condition.excludePathGlobs, (line) => {
    const hits = quoted.filter((q) => q.re.test(line));
    if (hits.length === 0) return null;
    const branchCtx = /(?:===|!==|==|!=|\bcase\s|\.includes\s*\()|\[[^\]]*['"`](?:claude|codex|antigravity)['"`][^\]]*['"`](?:claude|codex|antigravity)['"`]/.test(line);
    if (!branchCtx) return null;
    return `hardcoded harness name branch: ${hits.map((h) => h.name).join(', ')}`;
  });
}

async function evalFileMetric(
  rule: ArchitectureRule,
  condition: Extract<DeterministicCondition, { kind: 'file-metric' }>,
  facts: RuleFacts,
): Promise<RuleEvaluation> {
  const out = baseEval();
  const files = facts.files.filter(
    (f) => f.status === 'present' && matchesAnyGlob(f.file, condition.pathGlobs) && !matchesAnyGlob(f.file, condition.excludePathGlobs),
  );
  if (files.length === 0) return out;
  out.hasFacts = true;
  for (const meta of files) {
    const value =
      condition.metric === 'lines'
        ? meta.lineCount ?? (await facts.readSource(meta.file))?.split(/\r?\n/).length ?? 0
        : meta.symbolCount ?? facts.symbolsForFile(meta.file).length;
    const hit = condition.op === '>' ? value > condition.value : value >= condition.value;
    if (!hit) continue;
    if (!evidenceLevelSufficient('syntax', rule.minimumEvidenceLevel)) {
      out.insufficient.push({ subjectRef: `file:${meta.file}`, why: 'file metric is syntax level', evidenceKeys: [] });
      continue;
    }
    out.haveEvidenceLevels = ['syntax'];
    out.findings.push({
      ruleId: rule.id,
      subjectRef: `file:${meta.file}`,
      location: { file: meta.file },
      evidenceKeys: [],
      message: `${condition.metric} ${value} violates ${condition.op} ${condition.value}`,
      files: [meta.file],
      symbols: [],
    });
  }
  if (out.findings.length > 0) out.status = 'hit';
  else if (out.insufficient.length > 0) out.status = 'insufficient-evidence';
  return out;
}

function extractBalancedArray(content: string, marker: RegExp): string | null {
  const m = marker.exec(content);
  if (!m) return null;
  const start = content.indexOf('[', m.index + m[0].length - 1);
  if (start < 0) return null;
  let depth = 0;
  let quote: string | null = null;
  for (let i = start; i < content.length; i += 1) {
    const ch = content[i]!;
    if (quote) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '[') depth += 1;
    else if (ch === ']') {
      depth -= 1;
      if (depth === 0) return content.slice(start, i + 1);
    }
  }
  return null;
}

function parseServerEntries(
  content: string,
): Array<{ name: string; path: string }> | null {
  const marker = /export\s+const\s+(?:BUILTIN_)?MCP_SERVERS[^=]*=\s*/;
  const arr = extractBalancedArray(content, marker);
  if (!arr) return null;
  const out: Array<{ name: string; path: string }> = [];
  for (const key of ['name', 'path'] as const) void key;
  const objectRe = /\{[^{}]*\}/g;
  for (const m of arr.matchAll(objectRe)) {
    const block = m[0];
    const name = block.match(/\bname:\s*['"]([^'"]+)['"]/)?.[1];
    const p = block.match(/\bpath:\s*['"]([^'"]+)['"]/)?.[1];
    if (name && p) out.push({ name, path: p });
  }
  return out;
}

async function evalMcpClosure(rule: ArchitectureRule, facts: RuleFacts): Promise<RuleEvaluation> {
  const out = baseEval();
  let registryContent: string | null = null;
  let builtinContent: string | null = null;
  for (const meta of facts.files) {
    if (!meta.file.endsWith('.ts') || !meta.file.includes('/mcp/')) continue;
    const content = await facts.readSource(meta.file);
    if (!content) continue;
    if (!registryContent && /export\s+const\s+MCP_SERVERS\b/.test(content)) registryContent = content;
    if (!builtinContent && /export\s+const\s+BUILTIN_MCP_SERVERS\b/.test(content)) builtinContent = content;
  }
  if (!registryContent || !builtinContent) {
    out.status = 'insufficient-evidence';
    out.insufficient.push({
      subjectRef: 'structure:mcp-registry',
      why: registryContent ? 'BUILTIN_MCP_SERVERS source not found' : registryContent === null ? 'MCP_SERVERS source not found' : 'sources missing',
      evidenceKeys: [],
    });
    out.haveEvidenceLevels = ['syntax'];
    return out;
  }
  const registry = parseServerEntries(registryContent);
  const builtin = parseServerEntries(builtinContent);
  if (!registry || !builtin) {
    out.status = 'insufficient-evidence';
    out.insufficient.push({ subjectRef: 'structure:mcp-registry', why: 'could not parse MCP server definitions', evidenceKeys: [] });
    out.haveEvidenceLevels = ['syntax'];
    return out;
  }
  out.hasFacts = true;
  out.haveEvidenceLevels = ['syntax'];
  const setA = registry.map((s) => `${s.name}|${s.path}`).sort();
  const setB = builtin.map((s) => `${s.name}|${s.path}`).sort();
  if (JSON.stringify(setA) !== JSON.stringify(setB)) {
    const missingInBuiltin = setA.filter((x) => !setB.includes(x));
    const extraInBuiltin = setB.filter((x) => !setA.includes(x));
    out.findings.push({
      ruleId: rule.id,
      subjectRef: 'structure:mcp-registry',
      message: `MCP_SERVERS and BUILTIN_MCP_SERVERS differ (only registry: ${missingInBuiltin.join(', ') || '-'}; only builtin: ${extraInBuiltin.join(', ') || '-'})`,
      evidenceKeys: ['source:mcp/registry.ts:BUILTIN_MCP_SERVERS'],
      files: [],
      symbols: [],
    });
  }
  // toolRequest paths must hit at least one daemon route pattern when route table is discoverable.
  const toolPaths: string[] = [];
  const routePatterns: RegExp[] = [];
  for (const meta of facts.files) {
    if (!meta.file.endsWith('.ts')) continue;
    const content = await facts.readSource(meta.file);
    if (!content) continue;
    if (meta.file.includes('/mcp/')) {
      for (const m of content.matchAll(/method:\s*['"](GET|POST|PUT|PATCH|DELETE)['"]\s*,\s*path:\s*(?:'([^']+)'|"([^"]+)"|`([^`]+)`)/g)) {
        const pathValue = m[2] ?? m[3] ?? m[4] ?? '';
        if (pathValue) toolPaths.push(normalizeTemplatePath(pathValue));
      }
    }
    for (const m of content.matchAll(/pathname\s*(?:===|\.startsWith\()\s*['"]([^'"]+)['"]/g)) {
      if (m[1]) routePatterns.push(new RegExp(`^${m[1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    }
    for (const m of content.matchAll(/pathname\.match\(\s*\/\^?([^/]+)\//g)) {
      try {
        routePatterns.push(new RegExp(`^${m[1]}`));
      } catch {
        /* ignore invalid regex literals */
      }
    }
  }
  if (toolPaths.length === 0 || routePatterns.length === 0) {
    out.status = out.findings.length > 0 ? 'hit' : 'insufficient-evidence';
    if (out.findings.length === 0) {
      out.insufficient.push({
        subjectRef: 'structure:mcp-routes',
        why: 'toolRequest routes or daemon route table could not be extracted',
        evidenceKeys: [],
      });
    }
    return out;
  }
  for (const p of toolPaths) {
    const re = new RegExp(p);
    if (!routePatterns.some((r) => r.test(p) || re.test(r.source.replace(/^\^/, '').replace(/\$$/, '').replace(/\\\//g, '/').replace(/\d\+/g, '1').replace(/\[0-9\]\+/g, '1')))) {
      out.findings.push({
        ruleId: rule.id,
        subjectRef: `route:${p}`,
        message: `toolRequest path ${p} has no matching daemon route`,
        evidenceKeys: [`source:${p}`],
        files: [],
        symbols: [],
      });
    }
  }
  if (out.findings.length > 0) out.status = 'hit';
  return out;
}

function normalizeTemplatePath(raw: string): string {
  let out = '';
  for (const part of raw.split(/(\$\{[^}]+\})/)) {
    if (part.startsWith('${')) out += '[^/]+';
    else out += part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return out;
}

export async function evaluateRule(rule: ArchitectureRule, facts: RuleFacts): Promise<RuleEvaluation> {
  if (rule.mode !== 'deterministic' || rule.condition.kind === 'semantic-review') return baseEval();
  const condition = rule.condition;
  if (condition.kind === 'import-boundary') return evalImportBoundary(rule, condition, facts);
  if (condition.kind === 'import-type-only') return evalImportTypeOnly(rule, condition, facts);
  if (condition.kind === 'string-literal-pattern') return evalStringPattern(rule, condition, facts);
  if (condition.kind === 'harness-branch') return evalHarnessBranch(rule, condition, facts);
  if (condition.kind === 'file-metric') return evalFileMetric(rule, condition, facts);
  if (condition.kind === 'structure-check') return evalMcpClosure(rule, facts);
  return baseEval();
}

