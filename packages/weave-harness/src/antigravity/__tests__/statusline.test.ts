import { mkdtemp, readFile, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ANTIGRAVITY_STATUSLINE } from '../statusline.js';
import { AGY_STATUSLINE_SEGMENTS } from '../statusline-segments.js';

/**
 * agy 状态栏面：wire 写家目录 settings.json 的 `statusLine` 键（`{command,
 * enabled}` 裸形——不是 claude 的四字段形），generate 产 claude 平移的渲染脚本。
 * AGY_HOME 指临时目录隔离真机档。
 */

const savedHome = process.env.AGY_HOME;
let dir: string | null = null;

afterEach(async () => {
  if (savedHome === undefined) delete process.env.AGY_HOME;
  else process.env.AGY_HOME = savedHome;
  dir = null;
});

async function testHome(): Promise<string> {
  dir = await mkdtemp(path.join(tmpdir(), 'agy-sl-'));
  process.env.AGY_HOME = dir;
  return dir;
}

describe('antigravity statusline 面', () => {
  it('wire 写 {command, enabled} 进家目录 settings.json，其余键保留', async () => {
    const home = await testHome();
    await mkdir(path.join(home, '.gemini', 'antigravity-cli'), { recursive: true });
    await writeFile(
      path.join(home, '.gemini', 'antigravity-cli', 'settings.json'),
      JSON.stringify({ modelProvider: 'gemini', customModels: { 'm1': {} } }),
      'utf-8',
    );
    await ANTIGRAVITY_STATUSLINE.wire('/proj', { scriptPath: '/proj/.agents/helpers/statusline.cjs', refreshInterval: 30 });
    const parsed = JSON.parse(
      await readFile(path.join(home, '.gemini', 'antigravity-cli', 'settings.json'), 'utf-8'),
    ) as { statusLine?: { command?: string; enabled?: boolean }; modelProvider?: string };
    expect(parsed.statusLine?.command).toContain('statusline.cjs');
    expect(parsed.statusLine?.enabled).toBe(true);
    expect(parsed.statusLine && Object.keys(parsed.statusLine).sort()).toEqual(['command', 'enabled']);
    expect(parsed.modelProvider).toBe('gemini');
    expect(parsed['customModels']).toEqual({ 'm1': {} });
  });

  it('wire 幂等：重复调用不产生第二份键', async () => {
    const home = await testHome();
    await ANTIGRAVITY_STATUSLINE.wire('/proj', { scriptPath: '/x/statusline.cjs', refreshInterval: 30 });
    await ANTIGRAVITY_STATUSLINE.wire('/proj', { scriptPath: '/x/statusline.cjs', refreshInterval: 30 });
    const parsed = JSON.parse(
      await readFile(path.join(home, '.gemini', 'antigravity-cli', 'settings.json'), 'utf-8'),
    ) as Record<string, unknown>;
    expect(Object.keys(parsed).filter((k) => k === 'statusLine')).toHaveLength(1);
  });

  it('generate 产出自包含脚本（读 stdin 渲染、weave 版本戳）', () => {
    const script = ANTIGRAVITY_STATUSLINE.generate(
      {
        separator: ' ',
        align: 'left',
        logoText: '▊ weave',
        logoColor: 'magenta',
        powerline: { enabled: false },
        lines: [['model', 'context']],
        refreshInterval: 30,
        source: 'global',
        bar: { cells: 12, fill: '█', empty: '░' },
        divider: '',
        labelSeparator: ': ',
        segments: {},
      },
      { cacheDir: '/cache', version: '0.1.0' },
    );
    expect(script).toContain('weave statusline');
    expect(script).toContain('process.stdin.on');
    expect(script).toContain('used_percentage');
  });

  it('segments 词表 = agy 载荷能填的块（无 cost/rate）', () => {
    expect(ANTIGRAVITY_STATUSLINE.segments).toEqual(AGY_STATUSLINE_SEGMENTS);
    expect(AGY_STATUSLINE_SEGMENTS).not.toContain('cost');
    expect(AGY_STATUSLINE_SEGMENTS).not.toContain('rate');
  });
});
