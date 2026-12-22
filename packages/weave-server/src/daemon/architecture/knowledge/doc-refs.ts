import { existsSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import type { DocRef } from '@weavecode/core';
import { isInsideRoot } from '../baseline/scan-files.js';

export interface DocRefCheck {
  docRef: DocRef;
  ok: boolean;
  reason?: 'path-escaped' | 'file-missing' | 'section-missing' | 'quote-missing';
  line?: number;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function findHeading(lines: string[], section: string): { start: number; end: number } | null {
  const normalized = section.trim();
  const sectionNo = normalized.match(/^§\s*(\d+)/)?.[1] ?? normalized.match(/^(\d+)(?:[.\s、]|$)/)?.[1];
  let headingIdx = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!.trim();
    if (normalized.startsWith('#')) {
      if (line === normalized || line.replace(/\s+/g, ' ') === normalized.replace(/\s+/g, ' ')) {
        headingIdx = i;
        break;
      }
      if (normalized.includes('§') && line.includes(normalized)) {
        headingIdx = i;
        break;
      }
    } else if (sectionNo) {
      if (
        /^#+\s*§?\s*\d+/.test(line) &&
        (line.includes(`§${sectionNo}`) || new RegExp(`^#+\\s*${sectionNo}(?:[.、\\s)]|$)`).test(line))
      ) {
        headingIdx = i;
        break;
      }
    }
  }
  if (headingIdx < 0) return null;
  const headingLevel = (lines[headingIdx]!.trim().match(/^#+/) ?? ['#'])[0]!.length;
  let end = lines.length;
  for (let i = headingIdx + 1; i < lines.length; i += 1) {
    const m = lines[i]!.trim().match(/^(#+)\s/);
    if (m && m[1]!.length <= headingLevel) {
      end = i;
      break;
    }
  }
  return { start: headingIdx, end };
}

export function checkDocRef(projectRoot: string, docRef: DocRef): DocRefCheck {
  if (!docRef.file || path.isAbsolute(docRef.file) || docRef.file.split(/[\\/]/).includes('..')) {
    return { docRef, ok: false, reason: 'path-escaped' };
  }
  const rootReal = realpathSync(projectRoot);
  const abs = path.resolve(rootReal, docRef.file);
  if (!existsSync(abs)) return { docRef, ok: false, reason: 'file-missing' };
  let real: string;
  try {
    real = realpathSync(abs);
  } catch {
    return { docRef, ok: false, reason: 'file-missing' };
  }
  if (!isInsideRoot(real, rootReal)) return { docRef, ok: false, reason: 'path-escaped' };
  const text = readFileSync(real, 'utf-8');
  const lines = text.split(/\r?\n/);
  if (docRef.line && docRef.line > 0) {
    if (docRef.line > lines.length) return { docRef, ok: false, reason: 'section-missing' };
    if (docRef.quote && !lines[docRef.line - 1]!.includes(docRef.quote)) {
      return { docRef, ok: false, reason: 'quote-missing' };
    }
    return { docRef, ok: true, line: docRef.line };
  }
  if (docRef.section) {
    const heading = findHeading(lines, docRef.section);
    if (!heading) return { docRef, ok: false, reason: 'section-missing' };
    if (docRef.quote) {
      const window = lines.slice(heading.start, heading.end).join('\n');
      if (!window.includes(docRef.quote)) return { docRef, ok: false, reason: 'quote-missing' };
      const offset = lines.slice(heading.start, heading.end).findIndex((l) => l.includes(docRef.quote!));
      return { docRef, ok: true, line: heading.start + offset + 1 };
    }
    return { docRef, ok: true, line: heading.start + 1 };
  }
  if (docRef.quote) {
    const idx = lines.findIndex((l) => l.includes(docRef.quote!));
    if (idx < 0) return { docRef, ok: false, reason: 'quote-missing' };
    return { docRef, ok: true, line: idx + 1 };
  }
  return { docRef, ok: false, reason: 'section-missing' };
}

export function validateDocRefs(projectRoot: string, docRefs: readonly DocRef[]): DocRefCheck[] {
  return docRefs.map((ref) => checkDocRef(projectRoot, ref));
}

export function docRefAnchor(docRef: DocRef): string {
  return `${docRef.file}#${docRef.section ?? ''}${docRef.quote ? `:${escapeRegExp(docRef.quote)}` : ''}`;
}
