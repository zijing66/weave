import path from 'node:path';
import type { BaselineImportEdge, BaselineTsconfigAlias } from '@weavecode/core';
import type { WorkspaceReader } from './scan-files.js';

const SOURCE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];
const RESOLVE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.json'];
const MAX_EDGES_DEFAULT = 50_000;

export interface ImportGraphResult {
  edges: BaselineImportEdge[];
  truncated: boolean;
  warnings: string[];
}

export interface RawImport {
  specifier: string;
  kind: BaselineImportEdge['kind'];
  typeOnly: boolean;
  line: number;
  column: number;
}

function stripCommentsPreserveLines(raw: string): string[] {
  const out: string[] = [];
  let inBlock = false;
  for (const original of raw.split('\n')) {
    let line = '';
    let quote: string | null = null;
    let escape = false;
    for (let i = 0; i < original.length; i++) {
      const ch = original[i]!;
      const next = original[i + 1];
      if (inBlock) {
        if (ch === '*' && next === '/') {
          inBlock = false;
          line += '  ';
          i++;
        } else line += ' ';
        continue;
      }
      if (quote) {
        line += ch;
        if (escape) escape = false;
        else if (ch === '\\') escape = true;
        else if (ch === quote) quote = null;
        continue;
      }
      if (ch === '/' && next === '/') {
        line += ' '.repeat(original.length - i);
        break;
      }
      if (ch === '/' && next === '*') {
        inBlock = true;
        line += '  ';
        i++;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === '`') quote = ch;
      line += ch;
    }
    out.push(line);
  }
  return out;
}

function isTypeOnlyImportClause(text: string): boolean {
  const trimmed = text.trim();
  if (/^(?:import|export)\s+type\b/.test(trimmed)) return true;
  const named = trimmed.match(/^(?:import|export)\s*\{([\s\S]*?)\}/);
  if (!named) return false;
  const parts = named[1]!
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return parts.length > 0 && parts.every((p) => /^type\s+/.test(p));
}

export function extractRawImports(content: string): RawImport[] {
  const lines = stripCommentsPreserveLines(content);
  const found: RawImport[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (!trimmed) continue;

    for (const m of line.matchAll(/\brequire\s*\(\s*(['"])([^'"]+)\1\s*\)/g)) {
      found.push({
        specifier: m[2]!,
        kind: 'require',
        typeOnly: false,
        line: i + 1,
        column: (m.index ?? 0) + 1,
      });
    }
    for (const m of line.matchAll(/\bimport\s*\(\s*(['"])([^'"]+)\1\s*\)/g)) {
      found.push({
        specifier: m[2]!,
        kind: 'dynamic-import',
        typeOnly: false,
        line: i + 1,
        column: (m.index ?? 0) + 1,
      });
    }

    const sideEffect = trimmed.match(/^import\s+(['"])([^'"]+)\1\s*;?$/);
    if (sideEffect) {
      found.push({
        specifier: sideEffect[2]!,
        kind: 'import',
        typeOnly: false,
        line: i + 1,
        column: line.indexOf(sideEffect[2]!) + 1,
      });
      continue;
    }

    if (!/^(?:import|export)\b/.test(trimmed)) continue;
    if (/^export\s+(?:async\s+)?(?:const|let|var|function|class|interface|enum|namespace|default)\b/.test(trimmed)) {
      continue;
    }
    if (/^import\s*\(/.test(trimmed)) continue;

    const startLine = i + 1;
    let joined = trimmed;
    let end = i;
    const fromRe = /\bfrom\s*(['"])([^'"]+)\1/;
    let match = joined.match(fromRe);
    while (!match && end + 1 < lines.length && end - i < 30) {
      const nextTrim = lines[end + 1]!.trim();
      if (!nextTrim || /^(?:import|export)\b/.test(nextTrim)) break;
      end++;
      joined += `\n${nextTrim}`;
      match = joined.match(fromRe);
      if (joined.includes(';')) break;
    }
    if (!match) continue;
    const kind = /^import\b/.test(trimmed) ? 'import' : 'export';
    const spec = match[2]!;
    found.push({
      specifier: spec,
      kind,
      typeOnly: isTypeOnlyImportClause(joined),
      line: startLine,
      column: Math.max(1, lines[startLine - 1]!.indexOf(spec) + 1),
    });
    i = end;
  }
  return found;
}

function tryFile(fileSet: ReadonlySet<string>, candidate: string): string | null {
  const norm = path.posix.normalize(candidate).replace(/^\.\//, '');
  if (norm.startsWith('../') || norm === '..') return null;
  if (fileSet.has(norm)) return norm;
  for (const ext of RESOLVE_EXTENSIONS) {
    if (fileSet.has(`${norm}${ext}`)) return `${norm}${ext}`;
  }
  if (/\.(?:mjs|cjs|js)$/.test(norm)) {
    const stem = norm.replace(/\.(?:mjs|cjs|js)$/, '');
    for (const ext of ['.ts', '.tsx', '.mts', '.cts']) {
      if (fileSet.has(`${stem}${ext}`)) return `${stem}${ext}`;
    }
  }
  for (const ext of RESOLVE_EXTENSIONS) {
    if (fileSet.has(`${norm}/index${ext}`)) return `${norm}/index${ext}`;
  }
  return null;
}

function matchAlias(
  specifier: string,
  aliases: readonly BaselineTsconfigAlias[],
): BaselineTsconfigAlias | null {
  let best: BaselineTsconfigAlias | null = null;
  for (const a of aliases) {
    const star = a.alias.indexOf('*');
    const matches =
      star >= 0
        ? specifier.startsWith(a.alias.slice(0, star)) &&
          specifier.endsWith(a.alias.slice(star + 1))
        : specifier === a.alias;
    if (!matches) continue;
    if (!best || a.alias.length > best.alias.length) best = a;
  }
  return best;
}

function unwrapAliasSpecifier(specifier: string, alias: string): string {
  const star = alias.indexOf('*');
  if (star < 0) return '';
  return specifier.slice(star, specifier.length - (alias.length - star - 1));
}

export function resolveSpecifier(
  from: string,
  specifier: string,
  fileSet: ReadonlySet<string>,
  aliases: readonly BaselineTsconfigAlias[],
): { resolution: BaselineImportEdge['resolution']; to: string | null } {
  if (specifier.startsWith('./') || specifier.startsWith('../')) {
    const candidate = path.posix.join(path.posix.dirname(from), specifier);
    const to = tryFile(fileSet, candidate);
    return to ? { resolution: 'resolved', to } : { resolution: 'unresolved', to: null };
  }
  const alias = matchAlias(specifier, aliases);
  if (alias) {
    const middle = unwrapAliasSpecifier(specifier, alias.alias);
    for (const target of alias.targets) {
      const replaced = target.replace('*', middle);
      const base = path.posix.join(path.posix.dirname(alias.file), replaced);
      const to = tryFile(fileSet, base);
      if (to) return { resolution: 'resolved', to };
    }
    return { resolution: 'unresolved', to: null };
  }
  return { resolution: 'external', to: null };
}

export async function buildImportGraph(
  files: readonly string[],
  reader: WorkspaceReader,
  tsconfigAliases: readonly BaselineTsconfigAlias[],
): Promise<ImportGraphResult> {
  const fileSet = new Set(files);
  const edges: BaselineImportEdge[] = [];
  const warnings: string[] = [];
  let truncated = false;

  for (const file of files) {
    if (!SOURCE_EXTENSIONS.some((ext) => file.endsWith(ext))) continue;
    const content = await reader.read(file);
    if (content === null) {
      warnings.push(`unreadable:${file}`);
      continue;
    }
    for (const raw of extractRawImports(content)) {
      const resolved = resolveSpecifier(file, raw.specifier, fileSet, tsconfigAliases);
      if (edges.length >= MAX_EDGES_DEFAULT) {
        truncated = true;
        break;
      }
      edges.push({
        from: file,
        to: resolved.to,
        specifier: raw.specifier,
        kind: raw.kind,
        typeOnly: raw.typeOnly,
        resolution: resolved.resolution,
        confidence: resolved.resolution === 'resolved' ? 1 : resolved.resolution === 'external' ? 0.9 : 0.4,
        evidence: { file, line: raw.line, column: raw.column, kind: 'import' },
      });
    }
    if (truncated) break;
  }

  edges.sort((a, b) =>
    a.from.localeCompare(b.from) ||
    a.evidence.line - b.evidence.line ||
    a.evidence.column! - b.evidence.column! ||
    a.specifier.localeCompare(b.specifier),
  );
  return { edges, truncated, warnings };
}
