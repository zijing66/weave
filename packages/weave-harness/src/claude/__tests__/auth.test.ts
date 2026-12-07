import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, writeFile, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { claudeAuthStateOf, CLAUDE_AUTH_PROBE } from '../auth.js';

/**
 * claude 认证态探测：网关（settings.json env 两键）/ OAuth（.credentials.json
 * claudeAiOauth 键）/ env 兜底。homedir 注入临时目录隔离真机档。
 */

let savedToken: string | undefined;
let savedKey: string | undefined;
let home: string;

beforeEach(async () => {
  savedToken = process.env.ANTHROPIC_AUTH_TOKEN;
  savedKey = process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_AUTH_TOKEN;
  delete process.env.ANTHROPIC_API_KEY;
  home = await mkdtemp(path.join(tmpdir(), 'claude-auth-'));
});

afterEach(async () => {
  if (savedToken === undefined) delete process.env.ANTHROPIC_AUTH_TOKEN;
  else process.env.ANTHROPIC_AUTH_TOKEN = savedToken;
  if (savedKey === undefined) delete process.env.ANTHROPIC_API_KEY;
  else process.env.ANTHROPIC_API_KEY = savedKey;
  await rm(home, { recursive: true, force: true });
});

const writeSettings = async (env: Record<string, string>): Promise<void> => {
  await mkdir(path.join(home, '.claude'), { recursive: true });
  await writeFile(path.join(home, '.claude', 'settings.json'), JSON.stringify({ env }), 'utf-8');
};

describe('claudeAuthStateOf（三层轻判据）', () => {
  it('settings.json 网关两键齐 → gateway（最高优先）', async () => {
    await writeSettings({ ANTHROPIC_BASE_URL: 'https://gw', ANTHROPIC_AUTH_TOKEN: 't' });
    expect(await claudeAuthStateOf(home)).toBe('gateway');
  });

  it('网关只配 BASE_URL 没 token → 不算网关；.credentials.json 有 claudeAiOauth → oauth', async () => {
    await writeSettings({ ANTHROPIC_BASE_URL: 'https://gw' });
    await mkdir(path.join(home, '.claude'), { recursive: true });
    await writeFile(
      path.join(home, '.claude', '.credentials.json'),
      JSON.stringify({ claudeAiOauth: { accessToken: 'a' } }),
      'utf-8',
    );
    expect(await claudeAuthStateOf(home)).toBe('oauth');
  });

  it('盘上全无 → env 兜底；env 也没有 → none', async () => {
    expect(await claudeAuthStateOf(home)).toBe('none');
    process.env.ANTHROPIC_AUTH_TOKEN = 't';
    expect(await claudeAuthStateOf(home)).toBe('env');
  });

  it('probe：none 带 reason 引导句；ok 带 detail', async () => {
    const none = await CLAUDE_AUTH_PROBE.probe({ homedir: home });
    expect(none.state).toBe('none');
    expect(none.reason).toContain('claude');
    await writeSettings({ ANTHROPIC_BASE_URL: 'https://gw', ANTHROPIC_API_KEY: 'k' });
    const ok = await CLAUDE_AUTH_PROBE.probe({ homedir: home });
    expect(ok).toEqual({ state: 'ok', detail: 'gateway', viaGateway: true });
  });
});
