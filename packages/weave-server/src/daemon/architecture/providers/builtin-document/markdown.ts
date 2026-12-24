import path from 'node:path';
import type { ProviderEdge, ProviderFileResult, ProviderSymbol } from '@weavecode/core';
import { sha256Hex } from '../../index/discover.js';

export const DOCUMENT_PROVIDER_ID = 'builtin-document';
export const DOCUMENT_PROVIDER_VERSION = '1';
const MAX_SYMBOLS_PER_FILE = 5_000;
const MAX_REFERENCES_PER_FILE = 2_000;
const DOCUMENT_EXTENSIONS = ['.md', '.mdx'];
const EXTERNAL_LINK_RE = /^(?:https?:|mailto:|tel:|data:|javascript:|ftp:)/i;
const LINE_ANCHOR_RE = /^L\d+(?:-L?\d+)?$/i;

export function isDocumentLanguage(language: string | null | undefined): boolean {
  return (language ?? '').toLowerCase() === 'markdown';
}

export function isDocumentSourceFile(file: string): boolean {
  return DOCUMENT_EXTENSIONS.some((ext) => file.toLowerCase().endsWith(ext));
}

export function isDocumentFile(file: string, language: string | null | undefined): boolean {
  return isDocumentSourceFile(file) && isDocumentLanguage(language);
}

function moduleSymbolKey(file: string): string {
  return `doc1f_${sha256Hex(JSON.stringify(['builtin-document', 'syntax-location-v1', file])).slice(0, 32)}`;
}

function sectionSymbolKey(file: string, slug: string, line: number, column: number): string {
  return `doc1_${sha256Hex(
    JSON.stringify(['builtin-document', 'syntax-location-v1', file, 'section', slug, line, column]),
  ).slice(0, 32)}`;
}

export function documentAnchorSlug(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[`*_~]/g, '')
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

function slugify(value: string): string {
  return documentAnchorSlug(value);
}

function uniqueSlug(base: string, seen: Map<string, number>): string {
  const slug = base || 'section';
  const count = seen.get(slug) ?? 0;
  seen.set(slug, count + 1);
  return count === 0 ? slug : `${slug}-${count}`;
}

function decodePath(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function resolveTarget(
  docFile: string,
  rawTarget: string,
  fileSet: ReadonlySet<string>,
): { targetFile: string; anchor: string | null } | null {
  const raw = rawTarget.trim().replace(/^<|>$/g, '');
  if (!raw || EXTERNAL_LINK_RE.test(raw)) return null;
  const hashIndex = raw.indexOf('#');
  const beforeHash = hashIndex >= 0 ? raw.slice(0, hashIndex) : raw;
  const anchorRaw = hashIndex >= 0 ? raw.slice(hashIndex + 1) : '';
  const pathOnly = decodePath(beforeHash.split('?')[0] ?? '');
  if (!pathOnly) return null;
  const candidates: string[] = [];
  if (pathOnly.startsWith('/')) {
    candidates.push(path.posix.normalize(pathOnly.replace(/^\/+/, '')));
  } else {
    candidates.push(path.posix.normalize(path.posix.join(path.posix.dirname(docFile), pathOnly)));
    candidates.push(path.posix.normalize(pathOnly));
  }
  const anchor = anchorRaw ? decodePath(anchorRaw).trim() : null;
  for (const candidate of candidates) {
    if (!candidate || candidate === '..' || candidate.startsWith('../') || candidate.startsWith('/')) continue;
    if (fileSet.has(candidate)) {
      if (candidate === docFile) return null;
      return { targetFile: candidate, anchor: anchor && !LINE_ANCHOR_RE.test(anchor) ? anchor : null };
    }
    if (!path.posix.extname(candidate) && fileSet.has(`${candidate}.md`)) {
      if (`${candidate}.md` === docFile) return null;
      return { targetFile: `${candidate}.md`, anchor: anchor && !LINE_ANCHOR_RE.test(anchor) ? anchor : null };
    }
  }
  return null;
}

function inlineSymbolName(token: string): string | null {
  let value = token.trim();
  if (!value || /\s/.test(value)) return null;
  let explicitCall = false;
  if (value.endsWith('()')) {
    value = value.slice(0, -2);
    explicitCall = true;
  }
  if (!/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/.test(value)) return null;
  if (value.includes('.') || explicitCall) return value;
  if (/^[a-z][A-Za-z0-9_$]*$/.test(value) && /[A-Z]/.test(value)) return value;
  if (/^[A-Z][A-Za-z0-9_$]*$/.test(value) && /[a-z]/.test(value)) return value;
  return null;
}

export function parseMarkdownFile(
  file: string,
  content: string,
  contentHash: string,
  language: string | null,
  opts: { fileSet: ReadonlySet<string> },
): ProviderFileResult {
  if (!isDocumentFile(file, language)) {
    return { file, contentHash, language: language ?? undefined, status: 'skipped', symbols: [], edges: [] };
  }
  const lines = content.split('\n');
  const moduleKey = moduleSymbolKey(file);
  const symbols: ProviderSymbol[] = [
    {
      key: moduleKey,
      kind: 'module',
      name: path.posix.basename(file),
      qualifiedName: file,
      span: { startLine: 1, startColumn: 0, endLine: Math.max(1, lines.length), endColumn: 0 },
      identityQuality: 'syntax-location-v1',
      origin: 'documentation',
    },
  ];
  const edges: ProviderEdge[] = [];
  const seenRefs = new Set<string>();
  const slugCounts = new Map<string, number>();
  const sectionStack: Array<{ level: number; key: string }> = [];
  let currentSectionKey = moduleKey;
  let fenced = false;
  let truncated = false;

  const pushRef = (
    lineIndex: number,
    column: number,
    mode: 'link' | 'inline-code' | 'inline-symbol',
    target: { targetFile?: string; symbolRef?: string; anchor?: string },
  ): void => {
    if (edges.length >= MAX_REFERENCES_PER_FILE) {
      truncated = true;
      return;
    }
    const dedupeKey = [lineIndex + 1, column, mode, target.targetFile ?? '', target.symbolRef ?? '', target.anchor ?? ''].join(
      '\u0000',
    );
    if (seenRefs.has(dedupeKey)) return;
    seenRefs.add(dedupeKey);
    const ref = target.symbolRef ?? target.anchor;
    const to: ProviderEdge['to'] = {
      ...(target.targetFile ? { file: target.targetFile } : {}),
      ...(ref ? { ref } : {}),
    };
    edges.push({
      relation: 'references',
      from: { file, symbolKey: currentSectionKey },
      to,
      resolution: 'unresolved',
      confidence: 0.4,
      origin: 'documentation',
      analysisLevel: 'syntax',
      metadata: {
        documentReference: {
          mode,
          ...(target.targetFile ? { targetFile: target.targetFile } : {}),
          ...(target.symbolRef ? { symbolRef: target.symbolRef } : {}),
          ...(target.anchor ? { anchor: target.anchor } : {}),
        },
      },
      evidence: { file, line: lineIndex + 1, column: Math.max(0, column) },
    });
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (/^\s*(?:```|~~~)/.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;

    const heading = line.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (heading) {
      if (symbols.length >= MAX_SYMBOLS_PER_FILE) {
        truncated = true;
        break;
      }
      const level = heading[1]!.length;
      const name = heading[2]!.replace(/[`*_~]/g, '').trim();
      const slug = uniqueSlug(slugify(name), slugCounts);
      const column = Math.max(0, line.indexOf(name));
      const key = sectionSymbolKey(file, slug, i + 1, column);
      while (sectionStack.length > 0 && sectionStack[sectionStack.length - 1]!.level >= level) sectionStack.pop();
      const parent = sectionStack[sectionStack.length - 1];
      symbols.push({
        key,
        kind: 'namespace',
        name,
        qualifiedName: `${file}#${slug}`,
        parentSymbolKey: parent?.key ?? moduleKey,
        span: { startLine: i + 1, startColumn: column, endLine: i + 1, endColumn: line.length },
        identityQuality: 'syntax-location-v1',
        origin: 'documentation',
        metadata: { documentSection: true, level, slug },
      });
      sectionStack.push({ level, key });
      currentSectionKey = key;
      continue;
    }

    const linkRe = /\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
    const linkRanges: Array<[number, number]> = [];
    for (let match = linkRe.exec(line); match; match = linkRe.exec(line)) {
      const start = match.index;
      linkRanges.push([start, start + match[0].length]);
      if (start > 0 && line[start - 1] === '!') continue;
      const resolved = resolveTarget(file, match[2]!, opts.fileSet);
      if (!resolved) continue;
      const targetPath = match[2]!.split('#')[0] ?? '';
      const anchorColumn = Math.max(0, line.indexOf(targetPath, match.index));
      pushRef(i, anchorColumn, 'link', {
        targetFile: resolved.targetFile,
        ...(resolved.anchor ? { symbolRef: resolved.anchor, anchor: resolved.anchor } : {}),
      });
    }

    const codeRe = /(`+)([^`\n]+?)\1/g;
    for (let match = codeRe.exec(line); match; match = codeRe.exec(line)) {
      const start = match.index;
      if (linkRanges.some(([from, to]) => start >= from && start < to)) continue;
      const token = match[2]!.trim();
      if (!token) continue;
      const column = Math.max(0, line.indexOf(token, start));
      const withoutLine = token.replace(/:\d+(?::\d+)?$/, '');
      const pathCandidate = resolveTarget(file, withoutLine, opts.fileSet);
      if (pathCandidate) {
        pushRef(i, column, 'inline-code', {
          targetFile: pathCandidate.targetFile,
          ...(pathCandidate.anchor ? { symbolRef: pathCandidate.anchor, anchor: pathCandidate.anchor } : {}),
        });
        continue;
      }
      const symbol = inlineSymbolName(token);
      if (symbol) pushRef(i, column, 'inline-symbol', { symbolRef: symbol });
    }
  }

  return {
    file,
    contentHash,
    language: language ?? undefined,
    status: 'ok',
    analysisLevel: 'syntax',
    origin: 'documentation',
    symbols: symbols.slice(0, MAX_SYMBOLS_PER_FILE),
    edges,
    truncated,
  };
}
