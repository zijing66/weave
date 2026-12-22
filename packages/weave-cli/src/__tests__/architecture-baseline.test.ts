import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { baselineCommand } from '../commands/architecture/baseline.js';
import { archCommand } from '../commands/architecture/index.js';
import { CommandParser } from '../parser.js';
import type { CommandContext } from '../parser.js';

const dirs: string[] = [];
function mk(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'weave-arch-cli-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture(): string {
  const root = mk();
  mkdirSync(path.join(root, 'src'), { recursive: true });
  writeFileSync(
    path.join(root, 'package.json'),
    JSON.stringify({ name: 'fixture', version: '1.0.0', private: true }) + '\n',
  );
  writeFileSync(path.join(root, 'src/index.ts'), "import { x } from './x.js';\nexport const y = x;\n");
  writeFileSync(path.join(root, 'src/x.ts'), 'export const x = 1;\n');
  writeFileSync(path.join(root, 'CLAUDE.md'), '# Rule\n\n## Architecture\n');
  return root;
}

async function run(flags: Record<string, unknown>): Promise<{
  logs: string[];
  errors: string[];
  code: number;
}> {
  const logs: string[] = [];
  const errors: string[] = [];
  const logSpy = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => logs.push(a.map(String).join(' ')));
  const errSpy = vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => errors.push(a.map(String).join(' ')));
  const prev = process.exitCode;
  process.exitCode = 0;
  try {
    await baselineCommand.action!({
      flags,
      positional: [],
      raw: [],
      commandPath: ['arch', 'baseline'],
    } as CommandContext);
  } finally {
    logSpy.mockRestore();
    errSpy.mockRestore();
  }
  const code = process.exitCode as number;
  process.exitCode = prev;
  return { logs, errors, code };
}

describe('weave arch baseline', () => {
  it('is registered as the arch baseline subcommand', () => {
    expect(archCommand.name).toBe('arch');
    expect(archCommand.subcommands?.map((s) => s.name)).toContain('baseline');
    const parser = new CommandParser();
    parser.registerCommand(archCommand);
    const parsed = parser.parse(['arch', 'baseline', '--json', '--project', '/tmp/x']);
    expect(parsed.command).toEqual(['arch', 'baseline']);
    expect(parsed.flags.json).toBe(true);
    expect(parsed.flags.project).toBe('/tmp/x');
  });

  it('--json prints a deterministic report and does not create a cache DB or weave.db', async () => {
    const root = fixture();
    const { logs, code } = await run({ project: root, json: true });
    expect(code).toBe(0);
    const report = JSON.parse(logs.join('\n')) as Record<string, unknown>;
    expect(report.schemaVersion).toBe(1);
    expect(report.projectRoot).toBe(root);
    expect((report.counts as Record<string, number>).packages).toBe(1);
    expect((report.importEdges as unknown[]).length).toBeGreaterThan(0);
    expect(existsSync(path.join(root, '.weave/architecture/cache'))).toBe(false);
    expect(existsSync(path.join(root, 'weave.db'))).toBe(false);
  });

  it('default output is markdown; --out writes baseline.json and baseline.md relative to cwd', async () => {
    const root = fixture();
    const md = await run({ project: root });
    expect(md.logs.join('\n')).toContain('# Architecture Baseline Report');
    expect(md.logs.join('\n')).toContain('fixture');

    const outDir = mk();
    const out = await run({ project: root, out: outDir });
    expect(out.code).toBe(0);
    expect(existsSync(path.join(outDir, 'baseline.json'))).toBe(true);
    expect(existsSync(path.join(outDir, 'baseline.md'))).toBe(true);
    expect(JSON.parse(readFileSync(path.join(outDir, 'baseline.json'), 'utf-8')).schemaVersion).toBe(1);
  });

  it('--write only creates proposals and never overwrites existing different content', async () => {
    const root = fixture();
    const first = await run({ project: root, json: true, write: true });
    expect(first.code).toBe(0);
    expect(JSON.parse(first.logs.join('\n')).schemaVersion).toBe(1);
    expect(first.errors.join('\n')).toContain('已写入');
    const proposals = path.join(root, '.weave/architecture/proposals');
    expect(existsSync(proposals)).toBe(true);
    expect(existsSync(path.join(root, '.weave/architecture/cache'))).toBe(false);

    const second = await run({ project: root, json: true, write: true });
    expect(second.code).toBe(0);
    expect(second.errors.join('\n')).toContain('跳过');
  });

  it('fails with exit code 1 for a missing project directory', async () => {
    const missing = path.join(mk(), 'nope');
    const { errors, code } = await run({ project: missing, json: true });
    expect(code).toBe(1);
    expect(errors.join('\n')).toContain('失败');
  });
});
