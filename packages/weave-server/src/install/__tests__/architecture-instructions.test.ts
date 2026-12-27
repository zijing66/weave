import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  ARCHITECTURE_INSTRUCTION_END,
  ARCHITECTURE_INSTRUCTION_START,
  ensureArchitectureInstructions,
  removeArchitectureInstructions,
  removeArchitectureInstructionsFromText,
  upsertArchitectureInstructions,
} from '../architecture-instructions.js';

const dirs: string[] = [];
function tmpProject(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'weave-arch-instructions-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('architecture instruction block', () => {
  it('inserts after the weave managed block, is idempotent, and removal restores the original', () => {
    const original = '# P\n\n<!-- weave:start -->\nweave rules\n<!-- weave:end -->\n\n## User section\nkeep me\n';
    const once = upsertArchitectureInstructions(original);
    expect(once).toContain(ARCHITECTURE_INSTRUCTION_START);
    expect(once).toContain('architecture_explore');
    expect(once).toContain('weave arch explore');
    expect(once).toContain('## User section\nkeep me\n');
    expect(once.indexOf(ARCHITECTURE_INSTRUCTION_START)).toBeGreaterThan(once.indexOf('<!-- weave:end -->'));
    expect(upsertArchitectureInstructions(once)).toBe(once);
    expect(removeArchitectureInstructionsFromText(once)).toBe(original);
  });

  it('creates the block in an empty or user-only file without losing content', () => {
    expect(upsertArchitectureInstructions('')).toContain(ARCHITECTURE_INSTRUCTION_START);
    const user = '# User\n\nrules\n';
    const next = upsertArchitectureInstructions(user);
    expect(next.startsWith(user.trimEnd())).toBe(true);
    expect(removeArchitectureInstructionsFromText(next).trimEnd()).toBe(user.trimEnd());
  });

  it('writes the block next to the init block in CLAUDE.local.md when that is the only instruction file', async () => {
    const dir = tmpProject();
    writeFileSync(path.join(dir, 'CLAUDE.local.md'), '# Local\n\n<!-- weave:start -->\nrules\n<!-- weave:end -->\n');
    const target = await ensureArchitectureInstructions(dir, 'claude');
    expect(target).toBe(path.join(dir, 'CLAUDE.local.md'));
    const content = readFileSync(target, 'utf-8');
    expect(content).toContain(ARCHITECTURE_INSTRUCTION_START);
    expect(content).toContain('<!-- weave:start -->');
  });

  it('uses the shared CLAUDE.md when it holds the weave block', async () => {
    const dir = tmpProject();
    writeFileSync(path.join(dir, 'CLAUDE.md'), '<!-- weave:start -->\nrules\n<!-- weave:end -->\n');
    writeFileSync(path.join(dir, 'CLAUDE.local.md'), '<!-- weave:start -->\nlocal rules\n<!-- weave:end -->\n');
    const target = await ensureArchitectureInstructions(dir, 'claude');
    expect(target).toBe(path.join(dir, 'CLAUDE.md'));
    expect(readFileSync(path.join(dir, 'CLAUDE.local.md'), 'utf-8')).not.toContain(ARCHITECTURE_INSTRUCTION_START);
  });

  it('codex override file wins over shared AGENTS.md because the host ignores AGENTS.md when override exists', async () => {
    const dir = tmpProject();
    writeFileSync(path.join(dir, 'AGENTS.md'), 'shared\n');
    writeFileSync(path.join(dir, 'AGENTS.override.md'), 'override\n');
    const target = await ensureArchitectureInstructions(dir, 'codex');
    expect(target).toBe(path.join(dir, 'AGENTS.override.md'));
    expect(readFileSync(target, 'utf-8')).toContain(ARCHITECTURE_INSTRUCTION_START);
    expect(readFileSync(path.join(dir, 'AGENTS.md'), 'utf-8')).toBe('shared\n');
  });

  it('removes the block from candidate instruction files while preserving user content', async () => {
    const dir = tmpProject();
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'CLAUDE.md'), `# User\n\nkeep\n\n${upsertArchitectureInstructions('')}`);
    writeFileSync(path.join(dir, 'AGENTS.override.md'), `override\n\n${upsertArchitectureInstructions('')}`);
    await removeArchitectureInstructions(dir);
    expect(readFileSync(path.join(dir, 'CLAUDE.md'), 'utf-8')).toBe('# User\n\nkeep\n');
    expect(readFileSync(path.join(dir, 'AGENTS.override.md'), 'utf-8')).toBe('override\n');
    expect(readFileSync(path.join(dir, 'CLAUDE.md'), 'utf-8')).not.toContain(ARCHITECTURE_INSTRUCTION_END);
  });
});
