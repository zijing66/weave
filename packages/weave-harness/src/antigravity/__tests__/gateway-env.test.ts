import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { mkdtemp, writeFile, mkdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { agyLaunchEnv, agyGatewayModelOf } from '../gateway-env.js';
import { createRuntimeRegistry } from '../../index.js';

/**
 * agy 网关 spawn 注入：唯一持久化落点 = 共享面 `~/.gemini/config/config.json`
 * 的顶层 `gateway` 键（cc-switch 同一落点）。AGY_SHARED_HOME 指临时目录隔离真机
 * 档（真机档可能有 cc-switch 写的真键）；进程 env 已有的键不覆盖。
 */

let savedShared: string | undefined;
let savedKey: string | undefined;
let savedBaseUrl: string | undefined;
let home: string;

beforeEach(async () => {
  savedShared = process.env.AGY_SHARED_HOME;
  savedKey = process.env.GEMINI_API_KEY;
  savedBaseUrl = process.env.GOOGLE_GEMINI_BASE_URL;
  delete process.env.GEMINI_API_KEY;
  delete process.env.GOOGLE_GEMINI_BASE_URL;
  home = await mkdtemp(path.join(tmpdir(), 'agy-gwenv-'));
  process.env.AGY_SHARED_HOME = home;
});

afterEach(() => {
  if (savedShared === undefined) delete process.env.AGY_SHARED_HOME;
  else process.env.AGY_SHARED_HOME = savedShared;
  if (savedKey === undefined) delete process.env.GEMINI_API_KEY;
  else process.env.GEMINI_API_KEY = savedKey;
  if (savedBaseUrl === undefined) delete process.env.GOOGLE_GEMINI_BASE_URL;
  else process.env.GOOGLE_GEMINI_BASE_URL = savedBaseUrl;
});

const writeConfig = async (values: Record<string, unknown>): Promise<void> => {
  await mkdir(path.join(home, '.gemini', 'config'), { recursive: true });
  await writeFile(path.join(home, '.gemini', 'config', 'config.json'), JSON.stringify(values), 'utf-8');
};

describe('agyLaunchEnv（config.json gateway → spawn 注入）', () => {
  it('gateway 键齐全 → 注入两 env（url + key），不读 settings env 块', async () => {
    await writeConfig({ gateway: { enabled: true, url: 'http://gw:80', apiKey: 'sk-1' } });
    const out = await agyLaunchEnv();
    expect(out).toEqual({ GOOGLE_GEMINI_BASE_URL: 'http://gw:80', GEMINI_API_KEY: 'sk-1' });
  });

  it('gateway 未配 → 空对象（不注入、不猜）', async () => {
    await writeConfig({});
    expect(await agyLaunchEnv()).toEqual({});
  });

  it('enabled=false / 缺 url → 不注入', async () => {
    await writeConfig({ gateway: { enabled: false, url: 'http://gw', apiKey: 'k' } });
    expect(await agyLaunchEnv()).toEqual({});
    await writeConfig({ gateway: { enabled: true, apiKey: 'k' } });
    expect(await agyLaunchEnv()).toEqual({});
  });

  it('进程 env 同值的键不重复注入；异值覆盖（daemon 冻结旧值不压 config.json 真值）', async () => {
    process.env.GEMINI_API_KEY = 'sk-1';
    await writeConfig({ gateway: { enabled: true, url: 'http://gw:80', apiKey: 'sk-1' } });
    const out = await agyLaunchEnv();
    expect(out['GEMINI_API_KEY']).toBeUndefined();
    expect(out['GOOGLE_GEMINI_BASE_URL']).toBe('http://gw:80');
    // 异值：gateway 键赢
    process.env.GEMINI_API_KEY = 'stale';
    const out2 = await agyLaunchEnv();
    expect(out2['GEMINI_API_KEY']).toBe('sk-1');
  });
});

describe('agyGatewayModelOf（launchArgs 的 --model 来源）', () => {
  it('gateway.defaultModel → 模型名', async () => {
    await writeConfig({ gateway: { enabled: true, url: 'http://gw', defaultModel: 'gemini-4-carbon' } });
    expect(await agyGatewayModelOf()).toBe('gemini-4-carbon');
  });

  it('未配 gateway 但 settings 有 customModels → 兜底首键（cc-switch 抹 defaultModel 不空转）', async () => {
    await writeConfig({});
    // settings.json 落 AGY_HOME（测试隔离）：写 customModels + modelProvider
    const home2 = process.env.AGY_SHARED_HOME!;
    await mkdir(path.join(home2, '.gemini', 'antigravity-cli'), { recursive: true });
    await writeFile(
      path.join(home2, '.gemini', 'antigravity-cli', 'settings.json'),
      JSON.stringify({ modelProvider: 'gemini', customModels: { 'm-custom': { modelName: 'm-custom' } } }),
      'utf-8',
    );
    // AGY_HOME 未设时 agyHome() 走真家目录——测试进程设 AGY_HOME 同指隔离目录
    const savedHome = process.env.AGY_HOME;
    process.env.AGY_HOME = home2;
    try {
      expect(await agyGatewayModelOf()).toBe('m-custom');
    } finally {
      if (savedHome === undefined) delete process.env.AGY_HOME;
      else process.env.AGY_HOME = savedHome;
    }
  });

  it('models.defaultModelId 优先于 legacy gateway.defaultModel', async () => {
    await writeConfig({
      gateway: { enabled: true, url: 'http://gw', defaultModel: 'legacy-model' },
      models: { defaultModelId: 'cc-model', list: [{ modelId: 'cc-model' }] },
    });
    expect(await agyGatewayModelOf()).toBe('cc-model');
  });

  it('cc-switch 官方卡：config 无 gateway（或 enabled=false）不取模型', async () => {
    await writeConfig({ models: { defaultModelId: 'stale', list: [{ modelId: 'stale' }] } });
    const home2 = process.env.AGY_SHARED_HOME!;
    await mkdir(path.join(home2, '.gemini', 'antigravity-cli'), { recursive: true });
    await writeFile(path.join(home2, '.gemini', 'antigravity-cli', 'settings.json'), JSON.stringify({}), 'utf-8');
    const savedHome = process.env.AGY_HOME;
    process.env.AGY_HOME = home2;
    try {
      expect(await agyGatewayModelOf()).toBeNull();
    } finally {
      if (savedHome === undefined) delete process.env.AGY_HOME;
      else process.env.AGY_HOME = savedHome;
    }
  });

  it('全空档 → null（launchFlags 不加 --model）', async () => {
    const home2 = process.env.AGY_SHARED_HOME!;
    await mkdir(path.join(home2, '.gemini', 'antigravity-cli'), { recursive: true });
    await writeFile(path.join(home2, '.gemini', 'antigravity-cli', 'settings.json'), JSON.stringify({}), 'utf-8');
    const savedHome = process.env.AGY_HOME;
    process.env.AGY_HOME = home2;
    try {
      expect(await agyGatewayModelOf()).toBeNull();
    } finally {
      if (savedHome === undefined) delete process.env.AGY_HOME;
      else process.env.AGY_HOME = savedHome;
    }
  });

  it('写盘后即刻可读（与 config 槽 write 同一文件）', async () => {
    await writeConfig({ other: 1 });
    await writeFile(
      path.join(home, '.gemini', 'config', 'config.json'),
      JSON.stringify({ other: 1, gateway: { enabled: true, url: 'u', defaultModel: 'm1' } }),
      'utf-8',
    );
    expect(JSON.parse(await readFile(path.join(home, '.gemini', 'config', 'config.json'), 'utf-8')).gateway.defaultModel).toBe('m1');
    expect(await agyGatewayModelOf()).toBe('m1');
  });
});

describe('resume 规格的卡片时机（cardAt）', () => {
  it('agy 裸起不发 hook → 卡片跟首条消息；claude / codex 不声明（缺省 launch）', () => {
    const registry = createRuntimeRegistry();
    expect(registry.get('antigravity')?.resume?.cardAt).toBe('first-turn');
    expect(registry.get('claude')?.resume?.cardAt).toBeUndefined();
    expect(registry.get('codex')?.resume?.cardAt).toBeUndefined();
  });
});
