import { lstat, readFile, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  HARNESS_INSTRUCTION_FILES,
  HARNESS_KEYS,
  HARNESS_LOCAL_INSTRUCTION_FILES,
  type Harness,
} from '@weavecode/core';

export const ARCHITECTURE_INSTRUCTION_START = '<!-- weave-architecture:start -->';
export const ARCHITECTURE_INSTRUCTION_END = '<!-- weave-architecture:end -->';
const WEAVE_BLOCK_START = '<!-- weave:start -->';
const WEAVE_BLOCK_END = '<!-- weave:end -->';

export const ARCHITECTURE_INSTRUCTION_BLOCK = `${ARCHITECTURE_INSTRUCTION_START}
## Architecture tool (WAI)

When this project has a WAI index (\`weave arch status\`; cache in \`.weave/architecture/cache/\`), reach for weave's architecture tools before broad grep/read searches:

- **MCP tools** (when \`weave-architecture\` is connected): \`architecture_explore\` returns relevant symbol source, callers/callees, call paths, and blast radius in one call; \`architecture_change_context\` builds bounded task context; \`architecture_analyze_impact\` analyzes change impact.
- **CLI fallback** (no daemon needed): \`weave arch explore "<symbol or question>"\`, \`weave arch change-context --files <file>\`, \`weave arch impact --files <file>\`; \`weave arch index\` builds the index and \`weave arch reindex\` refreshes it.
- Results are read-only. If the index is missing, stale, or reports degraded/unresolved coverage, fall back to current source and file tools. Do not edit \`.weave/architecture/cache/\` directly.
${ARCHITECTURE_INSTRUCTION_END}`;

async function readIfExists(file: string): Promise<string | null> {
  try {
    return await readFile(file, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

function sharedInstructionFile(projectPath: string, harness: Harness): string {
  return path.join(projectPath, HARNESS_INSTRUCTION_FILES[harness][0]);
}

function localInstructionFile(projectPath: string, harness: Harness): string {
  return path.join(projectPath, HARNESS_LOCAL_INSTRUCTION_FILES[harness].file);
}

export function upsertArchitectureInstructions(content: string): string {
  const start = content.indexOf(ARCHITECTURE_INSTRUCTION_START);
  const end = content.indexOf(ARCHITECTURE_INSTRUCTION_END);
  if (start !== -1 && end > start) {
    return content.slice(0, start) + ARCHITECTURE_INSTRUCTION_BLOCK + content.slice(end + ARCHITECTURE_INSTRUCTION_END.length);
  }
  const weaveEnd = content.indexOf(WEAVE_BLOCK_END);
  if (weaveEnd !== -1) {
    const at = weaveEnd + WEAVE_BLOCK_END.length;
    const after = content.slice(at);
    const sep = after && !after.startsWith('\n') ? '\n' : '';
    return `${content.slice(0, at)}\n\n${ARCHITECTURE_INSTRUCTION_BLOCK}\n${sep}${after}`;
  }
  const trimmed = content.replace(/\s+$/, '');
  return trimmed ? `${trimmed}\n\n${ARCHITECTURE_INSTRUCTION_BLOCK}\n` : `${ARCHITECTURE_INSTRUCTION_BLOCK}\n`;
}

export function removeArchitectureInstructionsFromText(content: string): string {
  const start = content.indexOf(ARCHITECTURE_INSTRUCTION_START);
  const end = content.indexOf(ARCHITECTURE_INSTRUCTION_END);
  if (start === -1 || end < start) return content;
  const before = content.slice(0, start).replace(/\n+$/, '');
  const after = content.slice(end + ARCHITECTURE_INSTRUCTION_END.length).replace(/^\n+/, '');
  if (!before) return after;
  return after ? `${before}\n\n${after}` : `${before}\n`;
}

async function targetInstructionFile(projectPath: string, harness: Harness): Promise<string> {
  const shared = sharedInstructionFile(projectPath, harness);
  const local = localInstructionFile(projectPath, harness);
  if (HARNESS_LOCAL_INSTRUCTION_FILES[harness].semantics === 'override') {
    if ((await readIfExists(local)) !== null) return local;
    if ((await readIfExists(shared)) !== null) return shared;
    return local;
  }
  const sharedText = await readIfExists(shared);
  const localText = await readIfExists(local);
  if (sharedText !== null && sharedText.includes(WEAVE_BLOCK_START)) return shared;
  if (localText !== null) return local;
  if (sharedText !== null) return shared;
  return shared;
}

export async function ensureArchitectureInstructions(projectPath: string, harness: Harness): Promise<string> {
  const target = await targetInstructionFile(projectPath, harness);
  const existing = await readIfExists(target);
  const next = upsertArchitectureInstructions(existing ?? '');
  if (next !== existing) await writeFile(target, next, 'utf-8');
  return target;
}

export async function removeArchitectureInstructions(projectPath: string): Promise<void> {
  const files = new Set<string>();
  for (const harness of HARNESS_KEYS) {
    files.add(sharedInstructionFile(projectPath, harness));
    files.add(localInstructionFile(projectPath, harness));
  }
  for (const file of files) {
    const existing = await readIfExists(file);
    if (existing === null) continue;
    const next = removeArchitectureInstructionsFromText(existing);
    if (next === existing) continue;
    if (next.trim() === '') {
      const st = await lstat(file);
      if (st.isSymbolicLink()) await writeFile(file, '', 'utf-8');
      else await unlink(file);
      continue;
    }
    await writeFile(file, next, 'utf-8');
  }
}
