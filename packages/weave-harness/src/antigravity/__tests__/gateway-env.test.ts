import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { mkdtemp, writeFile, mkdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { agyLaunchEnv, agyGatewayModelOf } from '../gateway-env.js';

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

  it('进程 env 已有的键不覆盖', async () => {
    process.env.GEMINI_API_KEY = 'from-process';
    await writeConfig({ gateway: { enabled: true, url: 'http://gw:80', apiKey: 'sk-1' } });
    const out = await agyLaunchEnv();
    expect(out['GEMINI_API_KEY']).toBeUndefined();
    expect(out['GOOGLE_GEMINI_BASE_URL']).toBe('http://gw:80');
  });
});

describe('agyGatewayModelOf（launchArgs 的 --model 来源）', () => {
  it('gateway.defaultModel → 模型名', async () => {
    await writeConfig({ gateway: { enabled: true, url: 'http://gw', defaultModel: 'gemini-4-carbon' } });
    expect(await agyGatewayModelOf()).toBe('gemini-4-carbon');
  });

  it('未配 / enabled=false → null（launchFlags 不加 --model）', async () => {
    await writeConfig({});
    expect(await agyGatewayModelOf()).toBeNull();
    await writeConfig({ gateway: { enabled: false, defaultModel: 'm' } });
    expect(await agyGatewayModelOf()).toBeNull();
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
