import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { agyAuthStateOf, ANTIGRAVITY_AUTH_PROBE } from '../auth.js';

/**
 * agy 认证态探测（三层轻判据，零宿主进程）：网关配置 / env key / Windows 凭据
 * 管理器。AGY_HOME 指临时目录隔离真机档；win32 下 L3 会真跑 cmdkey（本机有
 * agy 条目 → 网关/env 都没配时判 oauth 而非 none），故断言按平台分流。
 */

let savedHome: string | undefined;
let savedSharedHome: string | undefined;
let savedKey: string | undefined;
let home: string;

beforeEach(async () => {
  savedHome = process.env.AGY_HOME;
  savedSharedHome = process.env.AGY_SHARED_HOME;
  savedKey = process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  home = await mkdtemp(path.join(tmpdir(), 'agy-auth-'));
  process.env.AGY_HOME = home;
  // 共享面（config.json gateway）同样隔离——真机档可能有 cc-switch 写的 gateway 键
  process.env.AGY_SHARED_HOME = home;
});

afterEach(() => {
  if (savedHome === undefined) delete process.env.AGY_HOME;
  else process.env.AGY_HOME = savedHome;
  if (savedSharedHome === undefined) delete process.env.AGY_SHARED_HOME;
  else process.env.AGY_SHARED_HOME = savedSharedHome;
  if (savedKey === undefined) delete process.env.GEMINI_API_KEY;
  else process.env.GEMINI_API_KEY = savedKey;
});

const writeSettings = async (values: Record<string, unknown>): Promise<void> => {
  await mkdir(path.join(home, '.gemini', 'antigravity-cli'), { recursive: true });
  await writeFile(path.join(home, '.gemini', 'antigravity-cli', 'settings.json'), JSON.stringify(values), 'utf-8');
};

describe('agyAuthStateOf（认证态四层轻判据）', () => {
  it('共享面 config.json gateway.enabled → gateway（最高优先）', async () => {
    await mkdir(path.join(home, '.gemini', 'config'), { recursive: true });
    await writeFile(
      path.join(home, '.gemini', 'config', 'config.json'),
      JSON.stringify({ gateway: { enabled: true, url: 'http://gw', apiKey: 'k' } }),
      'utf-8',
    );
    expect(await agyAuthStateOf()).toBe('gateway');
  });

  it('settings.json 网关已配（modelProvider=gemini + customModels）→ gateway', async () => {
    await writeSettings({ modelProvider: 'gemini', customModels: { 'm1': { modelName: 'm1' } } });
    process.env.GEMINI_API_KEY = 'k';
    expect(await agyAuthStateOf()).toBe('gateway');
  });

  it('env GEMINI_API_KEY → api-key；settings 无网关配置时 env 优先于凭据库', async () => {
    await writeSettings({});
    process.env.GEMINI_API_KEY = 'k';
    expect(await agyAuthStateOf()).toBe('api-key');
  });

  it('全空档 → win32 看凭据管理器（有条目 oauth / 无 none）；POSIX = none', async () => {
    await writeSettings({});
    const state = await agyAuthStateOf();
    if (process.platform === 'win32') {
      // 本机已 OAuth 登录（com.google.antigravity/agy 条目在）→ oauth；无条目机器 = none。
      expect(['oauth', 'none']).toContain(state);
    } else {
      expect(state).toBe('none');
    }
  });

  it('settings.json 缺失/坏 JSON → 不算网关（落到下一层判据，不炸）', async () => {
    await mkdir(path.join(home, '.gemini', 'antigravity-cli'), { recursive: true });
    await writeFile(path.join(home, '.gemini', 'antigravity-cli', 'settings.json'), '{broken', 'utf-8');
    const state = await agyAuthStateOf();
    expect(state === 'api-key' || state === 'oauth' || state === 'none' || state === 'unknown').toBe(true);
  });
});

describe('ANTIGRAVITY_AUTH_PROBE（面形状）', () => {
  it('ok 档带 detail（细分态）；none 档带引导 reason', async () => {
    await writeSettings({ modelProvider: 'gemini', customModels: { 'm1': {} } });
    const ok = await ANTIGRAVITY_AUTH_PROBE.probe({ homedir: home });
    expect(ok.state).toBe('ok');
    expect(ok.detail).toBe('gateway');

    await writeSettings({});
    const none = await ANTIGRAVITY_AUTH_PROBE.probe({ homedir: home });
    // 本机凭据管理器有 agy 条目时 oauth 档也判 ok——none 分支只在无条目机器可断言。
    if (none.state === 'none') expect(none.reason).toBeTruthy();
  });
});
