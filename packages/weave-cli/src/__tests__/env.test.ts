import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { envCommand } from '../commands/env.js';
import type { CommandContext } from '../parser.js';

const dirs: string[] = [];
const mk = (): string => {
  const d = mkdtempSync(path.join(tmpdir(), 'weave-env-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function run(dir: string): Promise<{ json: Record<string, unknown>; code: number }> {
  const logs: string[] = [];
  const spy = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => {
    logs.push(a.map(String).join(' '));
  });
  const prev = process.exitCode;
  process.exitCode = 0;
  try {
    await envCommand.action!({
      flags: { dir },
      positional: [],
      raw: [],
      commandPath: ['env'],
    } as CommandContext);
  } finally {
    spy.mockRestore();
  }
  const code = process.exitCode as number;
  process.exitCode = prev;
  return { json: JSON.parse(logs.join('\n')) as Record<string, unknown>, code };
}

describe('weave env', () => {
  it('非托管目录：managed=false、退出码 1', async () => {
    const { json, code } = await run(mk());
    expect(json.managed).toBe(false);
    expect(code).toBe(1);
  });

  it('从子目录上溯找到托管根：managed=true、退出码 0', async () => {
    const root = mk();
    mkdirSync(path.join(root, '.weave'), { recursive: true });
    writeFileSync(path.join(root, '.weave', 'token'), 'tok\n');
    const sub = path.join(root, 'a', 'b');
    mkdirSync(sub, { recursive: true });
    const { json, code } = await run(sub);
    expect(json.managed).toBe(true);
    expect(json.projectRoot).toBe(root);
    expect(String(json.tokenPath)).toMatch(/token$/);
    expect(code).toBe(0);
  });

  it('config.yaml 的 initVersion 一并回读', async () => {
    const root = mk();
    mkdirSync(path.join(root, '.weave'), { recursive: true });
    writeFileSync(path.join(root, '.weave', 'config.yaml'), 'initVersion: 1.2.3\n');
    const { json } = await run(root);
    expect(json.managed).toBe(true);
    expect(json.initVersion).toBe('1.2.3');
  });
});
