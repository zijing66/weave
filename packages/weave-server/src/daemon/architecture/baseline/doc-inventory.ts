import path from 'node:path';
import type { BaselineDocEntry } from '@weavecode/core';
import type { WorkspaceReader } from './scan-files.js';

function isDocFile(file: string): boolean {
  const base = path.posix.basename(file);
  if (file === 'CLAUDE.md' || file === 'CLAUDE.local.md') return true;
  if (file === 'docs/DECISIONS.md') return true;
  if (file.startsWith('docs/') && /^ARCHITECTURE.*\.md$/i.test(base)) return true;
  return file === 'SKILL.md' || file.endsWith('/SKILL.md');
}

export async function buildDocInventory(
  files: readonly string[],
  reader: WorkspaceReader,
): Promise<{ docRefs: BaselineDocEntry[]; warnings: string[] }> {
  const docRefs: BaselineDocEntry[] = [];
  const warnings: string[] = [];
  for (const file of files.filter(isDocFile).sort()) {
    const content = await reader.read(file, 2 * 1024 * 1024);
    if (content === null) {
      warnings.push(`unreadable:${file}`);
      continue;
    }
    const lines = content.split('\n');
    const headings: BaselineDocEntry['headings'] = [];
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i]!.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
      if (!m) continue;
      headings.push({ line: i + 1, level: m[1]!.length, text: m[2]!.trim() });
    }
    docRefs.push({ file, lineCount: lines.length, headings });
  }
  return { docRefs, warnings };
}
