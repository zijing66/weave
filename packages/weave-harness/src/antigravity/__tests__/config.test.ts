import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, writeFile, mkdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ANTIGRAVITY_CONFIG } from '../config.js';

/**
 * agy 配置面两档：user = settings.json（modelProvider/customModels）、
 * global = 共享面 config.json（gateway 键族，cc-switch 同一落点）。
 * 写盘只动词表键、未知键原样保留（§17）。
 */

let savedShared: string | undefined;
let home: string;

beforeEach(async () => {
  savedShared = process.env.AGY_SHARED_HOME;
  home = await mkdtemp(path.join(tmpdir(), 'agy-cfg-'));
  process.env.AGY_SHARED_HOME = home;
});

afterEach(() => {
  if (savedShared === undefined) delete process.env.AGY_SHARED_HOME;
  else process.env.AGY_SHARED_HOME = savedShared;
});

const ctx = () => ({ projectPath: null, homedir: path.join(home, 'userhome') });

describe('ANTIGRAVITY_CONFIG 两档读写', () => {
  it('global 档落 ~/.gemini/config/config.json；gateway 键写读往返', async () => {
    expect(ANTIGRAVITY_CONFIG.files(ctx()).map((f) => f.id)).toContain('global');
    const file = ANTIGRAVITY_CONFIG.files(ctx()).find((f) => f.id === 'global')!;
    const target = file.path(ctx());
    expect(target).toBe(path.join(home, 'userhome', '.gemini', 'config', 'config.json'));
    await ANTIGRAVITY_CONFIG.write('global', ctx(), {
      gateway: { enabled: true, url: 'http://gw:80', apiKey: 'sk', wireProtocol: 'genai', defaultModel: 'm1' },
    });
    const raw = JSON.parse(await readFile(target, 'utf-8'));
    expect(raw.gateway.enabled).toBe(true);
    expect(raw.gateway.defaultModel).toBe('m1');
    const read = await ANTIGRAVITY_CONFIG.read('global', ctx());
    expect(read['gateway']).toBeTruthy();
  });

  it('global 档写盘保留未知键（plugins 等用户/其他工具的键不抹）', async () => {
    const file = ANTIGRAVITY_CONFIG.files(ctx()).find((f) => f.id === 'global')!;
    const target = file.path(ctx());
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, JSON.stringify({ plugins: { swarm: { enabled: true } }, gateway: { enabled: false } }));
    await ANTIGRAVITY_CONFIG.write('global', ctx(), {
      gateway: { enabled: true, url: 'u', apiKey: 'k' },
    });
    const raw = JSON.parse(await readFile(target, 'utf-8'));
    expect(raw.plugins).toEqual({ swarm: { enabled: true } });
    expect(raw.gateway.enabled).toBe(true);
  });

  it('user 档词表不含 gateway；global 档词表只有 gateway', () => {
    const user = ANTIGRAVITY_CONFIG.catalog('user');
    expect(user.keys.some((k) => k.key.startsWith('gateway.'))).toBe(false);
    expect(user.keys.some((k) => k.key === 'modelProvider')).toBe(true);
    const global = ANTIGRAVITY_CONFIG.catalog('global');
    expect(global.keys.every((k) => k.key.startsWith('gateway.') || k.key === 'models')).toBe(true);
    expect(global.keys.some((k) => k.key === 'models')).toBe(true);
  });

  it('user 档写盘保留 statusLine / trustedWorkspaces 等未知键', async () => {
    const file = ANTIGRAVITY_CONFIG.files(ctx()).find((f) => f.id === 'user')!;
    const target = file.path(ctx());
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, JSON.stringify({ statusLine: { command: 'x' }, modelProvider: 'gemini' }));
    await ANTIGRAVITY_CONFIG.write('user', ctx(), { modelProvider: 'gemini', customModels: { m1: { modelName: 'm1' } } });
    const raw = JSON.parse(await readFile(target, 'utf-8'));
    expect(raw.statusLine).toEqual({ command: 'x' });
    expect(raw.customModels).toBeTruthy();
  });

  it('toolPermission 收进 user 档词表，写盘不过滤丢失', async () => {
    const permsApply = (v: Record<string, unknown>) => ANTIGRAVITY_CONFIG.permissions!.apply(v, 'always-proceed');
    expect(ANTIGRAVITY_CONFIG.catalog('user').keys.some((k) => k.key === 'toolPermission')).toBe(true);
    const file = ANTIGRAVITY_CONFIG.files(ctx()).find((f) => f.id === 'user')!;
    const target = file.path(ctx());
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, JSON.stringify({ customModels: { m1: { modelName: 'm1' } } }));
    // 真实链路：读现值 → apply → 写回（write 是全量语义，缺的词表键会被删）
    const current = await ANTIGRAVITY_CONFIG.read('user', ctx());
    await ANTIGRAVITY_CONFIG.write('user', ctx(), permsApply(current));
    const raw = JSON.parse(await readFile(target, 'utf-8'));
    expect(raw.toolPermission).toBe('always-proceed');
    expect(raw.customModels).toEqual({ m1: { modelName: 'm1' } });
  });
});

describe('ANTIGRAVITY_CONFIG.gateway（网关子面）', () => {
  it('落 global 档；apply 写 cc-switch 同形 gateway + models（不再写 settings customModels）', () => {
    const gw = ANTIGRAVITY_CONFIG.gateway!;
    expect(gw.file).toBe('global');
    expect(gw.wireFormats.map((w) => w.id)).toEqual(['genai', 'openai']);
    const out = gw.apply({
      view: { gateway: { enabled: false, url: 'old' }, unknownKey: 1 },
      baseUrl: 'http://gw:80/v1beta/',
      authToken: 'sk',
      model: 'm1',
      wireFormat: 'genai',
    });
    expect(out.values.gateway).toEqual({
      enabled: true,
      url: 'http://gw:80',
      apiKey: 'sk',
      wireProtocol: 'genai',
      customHeaders: { 'x-goog-api-key': 'sk' },
    });
    expect(out.values.models).toEqual({ defaultModelId: 'm1', list: [{ modelId: 'm1' }] });
    expect(out.values.unknownKey).toBe(1);
    expect(out.sideEffects).toEqual([{ file: 'user', values: { modelProvider: undefined } }]);
  });

  it('configured：enabled+url+apiKey 齐给 ok，缺一 pending 带 detail', () => {
    const gw = ANTIGRAVITY_CONFIG.gateway!;
    expect(gw.configured({ gateway: { enabled: true, url: 'u', apiKey: 'k' } }).state).toBe('ok');
    expect(gw.configured({ gateway: { enabled: false, url: 'u', apiKey: 'k' } }).state).toBe('pending');
    const partial = gw.configured({ gateway: { enabled: true, url: 'u' } });
    expect(partial.state).toBe('pending');
    expect(partial.detail).toContain('apiKey');
  });

  it('wireFormat 表外值回落 defaultWireFormat', () => {
    const gw = ANTIGRAVITY_CONFIG.gateway!;
    const out = gw.apply({ view: {}, baseUrl: 'u', authToken: 'k', wireFormat: 'bogus' });
    expect(out.values.gateway.wireProtocol).toBe('genai');
  });

  it('apply 带 models 清单：写 models.defaultModelId + list（tier=default 选中）', () => {
    const gw = ANTIGRAVITY_CONFIG.gateway!;
    const out = gw.apply({
      view: { gateway: { url: 'old' } },
      baseUrl: 'u',
      authToken: 'k',
      models: [
        { id: 'm1', tier: 'default', name: 'Model One' },
        { id: 'm2' },
      ],
      wireFormat: 'genai',
    });
    expect(out.values.models).toEqual({
      defaultModelId: 'm1',
      list: [{ modelId: 'm1', displayName: 'Model One' }, { modelId: 'm2' }],
    });
    const side = out.sideEffects![0]!;
    expect(side.file).toBe('user');
    expect(side.values).toEqual({ modelProvider: undefined });
  });

  it('apply 带 models 但无 tier=default：取首条为 defaultModelId', () => {
    const gw = ANTIGRAVITY_CONFIG.gateway!;
    const out = gw.apply({
      view: { gateway: { defaultModel: 'existing' } },
      baseUrl: 'u',
      authToken: 'k',
      models: [{ id: 'm1' }],
      wireFormat: 'genai',
    });
    expect(out.values.models).toEqual({ defaultModelId: 'm1', list: [{ modelId: 'm1' }] });
  });

  it('reset：清 gateway 与 models（官方登录），并撤掉 settings modelProvider', () => {
    const gw = ANTIGRAVITY_CONFIG.gateway!;
    const out = gw.reset({
      gateway: { enabled: true, url: 'u', apiKey: 'k' },
      models: { defaultModelId: 'm1', list: [{ modelId: 'm1' }] },
      plugins: { x: 1 },
    });
    expect(out.values.gateway).toBeUndefined();
    expect(out.values.models).toBeUndefined();
    expect(out.values.plugins).toEqual({ x: 1 });
    expect(out.sideEffects).toEqual([{ file: 'user', values: { modelProvider: undefined } }]);
  });
});

describe('ANTIGRAVITY_CONFIG.permissions（权限子面）', () => {
  const perms = ANTIGRAVITY_CONFIG.permissions!;

  it('单键 toolPermission 四档，推荐档 = always-proceed', () => {
    expect(perms.file).toBe('user');
    expect(perms.recommended).toBe('always-proceed');
    expect(perms.modes.map((m) => m.id)).toEqual([
      'always-proceed',
      'request-review',
      'strict',
      'proceed-in-sandbox',
    ]);
    const out = perms.apply({ modelProvider: 'gemini', customModels: { m1: {} } }, 'always-proceed');
    expect(out.toolPermission).toBe('always-proceed');
    expect(out.modelProvider).toBe('gemini');
    expect(() => perms.apply({}, 'nope')).toThrow(/未知权限档/);
  });

  it('current 对词表；表外值给 null', () => {
    expect(perms.current({ toolPermission: 'strict' })).toBe('strict');
    expect(perms.current({ toolPermission: 'whatever' })).toBeNull();
    expect(perms.current({})).toBeNull();
  });

  it('reset 删键', () => {
    expect(perms.reset({ toolPermission: 'strict', modelProvider: 'gemini' })).toEqual({ modelProvider: 'gemini' });
  });
});

describe('ANTIGRAVITY_CONFIG.models（连通性测试）', () => {
  it('缺 baseUrl/key/模型 → 不发起请求，credential 如实', async () => {
    const r = await ANTIGRAVITY_CONFIG.models({ values: {} });
    expect(r.credential).toBe('none');
    expect(r.models).toEqual([]);
  });

  it('表单值优先（保存前可测未落盘的值）；测试模式打不通抛错，拉清单不丢清单', async () => {
    const values = { gateway: { enabled: true, url: 'http://127.0.0.1:1', apiKey: 'k', defaultModel: 'm1' } };
    const list = await ANTIGRAVITY_CONFIG.models({ values, timeoutMs: 2000 });
    expect(list.models.map((m) => m.id)).toEqual(['m1']);
    expect(list.credential).toBe('set');
    await expect(
      ANTIGRAVITY_CONFIG.models({ values, timeoutMs: 2000, mode: 'test' }),
    ).rejects.toThrow(/Gateway unreachable|responded/i);
  });

  it('拉清单按接口格式问网关（GenAI /v1beta/models?pageSize=1000），拿不到回落本地清单', async () => {
    const seen: Array<{ url: string; headers: Record<string, string> }> = [];
    vi.stubGlobal('fetch', async (url: string, init: { headers: Record<string, string> }) => {
      seen.push({ url, headers: init.headers });
      if (url === 'http://gw.example/v1beta/models?pageSize=1000') {
        return {
          ok: true,
          json: async () => ({ models: [{ name: 'models/gemini-x', displayName: 'Gemini X' }] }),
        };
      }
      return { ok: false, status: 404, text: async () => 'nf' };
    });
    try {
      const out = await ANTIGRAVITY_CONFIG.models({
        values: { gateway: { url: 'http://gw.example', apiKey: 'k', defaultModel: 'm1' } },
      });
      expect(seen[0].url).toBe('http://gw.example/v1beta/models?pageSize=1000');
      expect(seen[0].headers['x-goog-api-key']).toBe('k');
      expect(out.models).toEqual([{ id: 'gemini-x', name: 'Gemini X' }]);
      expect(out.credential).toBe('ok');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('OpenAI 线格式走 /v1/models（Bearer + data[]），modelsUrl 精确覆写', async () => {
    const seen: Array<{ url: string; headers: Record<string, string> }> = [];
    vi.stubGlobal('fetch', async (url: string, init: { headers: Record<string, string> }) => {
      seen.push({ url, headers: init.headers });
      if (url === 'https://custom.example/models') {
        return { ok: true, json: async () => ({ data: [{ id: 'gpt-5.6-sol', name: 'Sol' }] }) };
      }
      return { ok: false, status: 404, text: async () => 'nf' };
    });
    try {
      const out = await ANTIGRAVITY_CONFIG.models({
        values: { gateway: { url: 'http://gw.example', apiKey: 'k', wireProtocol: 'openai', defaultModel: 'm1' } },
        modelsUrl: 'https://custom.example/models',
      });
      expect(seen[0].url).toBe('https://custom.example/models');
      expect(seen[0].headers['authorization']).toBe('Bearer k');
      expect(out.models).toEqual([{ id: 'gpt-5.6-sol', name: 'Sol' }]);
      expect(out.credential).toBe('ok');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
