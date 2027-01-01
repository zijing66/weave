import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { CONFIG_SHAPE_OVERRIDES } from '../config-shapes.js';
import { CLAUDE_CONFIG, ensureTrustAccepted } from '../config.js';

const tmpDirs: string[] = [];

function tmpHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'weave-config-'));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function ctxOf(homedir: string, projectPath: string | null = null): { projectPath: string | null; homedir: string } {
  return { projectPath, homedir };
}

describe('claude 配置面', () => {
  it('四个档位的落点', () => {
    const home = tmpHome();
    const project = path.join(home, 'proj');
    const files = CLAUDE_CONFIG.files(ctxOf(home, project));
    const byId = Object.fromEntries(files.map((f) => [f.id, f.path(ctxOf(home, project))]));
    expect(byId['user']).toBe(path.join(home, '.claude', 'settings.json'));
    expect(byId['project']).toBe(path.join(project, '.claude', 'settings.json'));
    expect(byId['projectLocal']).toBe(path.join(project, '.claude', 'settings.local.json'));
    expect(byId['global']).toBe(path.join(home, '.claude.json'));
    const noProject = Object.fromEntries(files.map((f) => [f.id, f.path(ctxOf(home))]));
    expect(noProject['project']).toBe('');
  });

  it('global 档只给文档里的 global 键，且不摆 env 变量', () => {
    const catalog = CLAUDE_CONFIG.catalog('global');
    expect(catalog.keys.length).toBeGreaterThan(0);
    expect(catalog.keys.every((k) => k.scope === 'global')).toBe(true);
    expect(catalog.envVars).toEqual([]);
    expect(CLAUDE_CONFIG.catalog('user').envVars.length).toBeGreaterThan(300);
  });

  it('值形状：对象/数组类键不再把字段名当成分支选项', () => {
    const keys = [...CLAUDE_CONFIG.catalog('user').keys, ...CLAUDE_CONFIG.catalog('global').keys];
    const conflated = keys.filter((k) => k.shape === undefined && /object|array of|map of/i.test(k.type) && k.options?.length);
    expect(conflated.map((k) => k.key)).toEqual([]);

    const modelSettings = keys.find((k) => k.key === 'modelSettings');
    expect(modelSettings?.shape).toBe('map');
    expect(modelSettings?.fields?.find((f) => f.name === 'effortLevel')?.options).toEqual([
      'low',
      'medium',
      'high',
      'xhigh',
    ]);
  });

  it('值形状：文档里写成「array of … each with …」的键都被覆盖表补上元素字段', () => {
    const keys = [...CLAUDE_CONFIG.catalog('user').keys, ...CLAUDE_CONFIG.catalog('global').keys];
    const rows = keys.filter((k) => /^array of (objects|rows)/i.test(k.type));
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.filter((k) => k.shape !== 'array' || !k.fields?.length).map((k) => k.key)).toEqual([]);

    // 覆盖表里的每个键都得在词表里真存在——文档改名时要在这里炸，而不是静默失效
    const byKey = new Map(keys.map((k) => [k.key, k]));
    expect(Object.keys(CONFIG_SHAPE_OVERRIDES).filter((key) => !byKey.has(key))).toEqual([]);
    for (const [key, override] of Object.entries(CONFIG_SHAPE_OVERRIDES)) {
      const spec = byKey.get(key);
      expect(spec?.shape ?? override.shape).toBe(override.shape);
      expect(spec?.fields?.map((f) => f.name)).toEqual(override.fields?.map((f) => f.name));
    }
  });

  it('读写回环：未知键原样保留，词表外的顶层键不被动', async () => {
    const home = tmpHome();
    const file = path.join(home, '.claude', 'settings.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ model: 'opus', userCrutch: { a: 1 } }), 'utf8');

    const before = await CLAUDE_CONFIG.read('user', ctxOf(home));
    expect(before['model']).toBe('opus');
    expect(before['userCrutch']).toBeUndefined();

    await CLAUDE_CONFIG.write('user', ctxOf(home), { model: 'sonnet', env: { FOO: '1' } });
    const after = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
    expect(after['model']).toBe('sonnet');
    expect(after['env']).toEqual({ FOO: '1' });
    expect(after['userCrutch']).toEqual({ a: 1 });
  });

  it('global 档全量读写：外部键（projects 等）读得到、写回原样保留', async () => {
    const home = tmpHome();
    const file = path.join(home, '.claude.json');
    const globalKeys = CLAUDE_CONFIG.catalog('global').keys.map((k) => k.key);
    fs.writeFileSync(file, JSON.stringify({ projects: { '/x': {} }, [globalKeys[0]]: 'old' }), 'utf8');

    const before = await CLAUDE_CONFIG.read('global', ctxOf(home));
    expect(before['projects']).toEqual({ '/x': {} });
    expect(before[globalKeys[0]]).toBe('old');

    await CLAUDE_CONFIG.write('global', ctxOf(home), { [globalKeys[0]]: 'new' });
    const after = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
    expect(after[globalKeys[0]]).toBe('new');
    expect(after['projects']).toEqual({ '/x': {} });
  });

  it('文件缺失 → 空对象；坏 JSON → 明确报错', async () => {
    const home = tmpHome();
    expect(await CLAUDE_CONFIG.read('user', ctxOf(home))).toEqual({});
    const file = path.join(home, '.claude', 'settings.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{oops', 'utf8');
    await expect(CLAUDE_CONFIG.read('user', ctxOf(home))).rejects.toThrow(/不是合法 JSON/);
  });

  it('模型列表：凭配置里的 baseUrl + key 取，解析 Anthropic 形状', async () => {
    const seen: Array<{ url: string; headers: Record<string, string> }> = [];
    vi.stubGlobal('fetch', async (url: string, init: { headers: Record<string, string> }) => {
      seen.push({ url, headers: init.headers });
      return {
        ok: true,
        json: async () => ({ data: [{ id: 'claude-opus-5-5', display_name: 'Opus 5.5', created_at: '2026-01-01' }] }),
      };
    });
    try {
      const out = await CLAUDE_CONFIG.models({
        values: { env: { ANTHROPIC_BASE_URL: 'https://gw.example/v1/', ANTHROPIC_API_KEY: 'sk-1' } },
      });
      expect(out.baseUrl).toBe('https://gw.example');
      expect(out.credential).toBe('ok');
      expect(out.models).toEqual([{ id: 'claude-opus-5-5', name: 'Opus 5.5', createdAt: '2026-01-01' }]);
      expect(seen[0].url).toBe('https://gw.example/v1/models?limit=1000');
      expect(seen[0].headers['x-api-key']).toBe('sk-1');
      expect(seen[0].headers['anthropic-version']).toBe('2023-06-01');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('模型列表：项目档没配地址/凭据时继承 user 档的 env', async () => {
    const home = tmpHome();
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.writeFileSync(
      path.join(home, '.claude', 'settings.json'),
      JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://gw.example/v1/', ANTHROPIC_AUTH_TOKEN: 'tok-u' } }),
      'utf8',
    );

    const seen: Array<{ url: string; headers: Record<string, string> }> = [];
    vi.stubGlobal('fetch', async (url: string, init: { headers: Record<string, string> }) => {
      seen.push({ url, headers: init.headers });
      return { ok: true, json: async () => ({ data: [] }) };
    });
    try {
      const out = await CLAUDE_CONFIG.models({
        values: { env: { WEAVE_ENABLED: 'true' } },
        file: 'project',
        homedir: home,
      });
      expect(out.baseUrl).toBe('https://gw.example');
      expect(out.credential).toBe('ok');
      expect(seen[0].url).toBe('https://gw.example/v1/models?limit=1000');
      expect(seen[0].headers['authorization']).toBe('Bearer tok-u');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('模型列表：当前档自己的 env 优先于 user 档继承', async () => {
    const home = tmpHome();
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.writeFileSync(
      path.join(home, '.claude', 'settings.json'),
      JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://user-gw.example', ANTHROPIC_API_KEY: 'sk-user' } }),
      'utf8',
    );

    const seen: Array<{ url: string; headers: Record<string, string> }> = [];
    vi.stubGlobal('fetch', async (url: string, init: { headers: Record<string, string> }) => {
      seen.push({ url, headers: init.headers });
      return { ok: true, json: async () => ({ data: [] }) };
    });
    try {
      const out = await CLAUDE_CONFIG.models({
        values: { env: { ANTHROPIC_BASE_URL: 'https://proj-gw.example', ANTHROPIC_AUTH_TOKEN: 'tok-p' } },
        file: 'project',
        homedir: home,
      });
      expect(out.baseUrl).toBe('https://proj-gw.example');
      expect(out.credential).toBe('ok');
      expect(seen[0].headers['authorization']).toBe('Bearer tok-p');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('模型列表：显式入参优先，失败带 HTTP 状态', async () => {
    vi.stubGlobal('fetch', async () => ({ ok: false, status: 401, text: async () => 'unauthorized' }));
    try {
      await expect(
        CLAUDE_CONFIG.models({ values: {}, baseUrl: 'https://gw.example', authToken: 'tok' }),
      ).rejects.toThrow(/401/);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('模型列表：modelsUrl 精确覆写 + 候选后缀回退（对齐 cc-switch）', async () => {
    const seen: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      seen.push(url);
      if (url.endsWith('/v1/models?limit=1000')) return { ok: false, status: 404, text: async () => 'nf' };
      return { ok: true, json: async () => ({ data: [{ id: 'claude-custom' }] }) };
    });
    try {
      const out = await CLAUDE_CONFIG.models({
        values: {},
        baseUrl: 'https://gw.example/anthropic',
        authToken: 'tok',
      });
      expect(seen).toEqual([
        'https://gw.example/anthropic/v1/models?limit=1000',
        'https://gw.example/v1/models?limit=1000',
        'https://gw.example/models?limit=1000',
      ]);
      expect(out.models).toEqual([{ id: 'claude-custom' }]);

      seen.length = 0;
      const overridden = await CLAUDE_CONFIG.models({
        values: {},
        baseUrl: 'https://gw.example',
        authToken: 'tok',
        modelsUrl: 'https://gw.example/custom/list',
      });
      expect(seen).toEqual(['https://gw.example/custom/list']);
      expect(overridden.models).toEqual([{ id: 'claude-custom' }]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('官方模型：用本机 OAuth token 走 Anthropic /v1/models', async () => {
    const home = tmpHome();
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.writeFileSync(
      path.join(home, '.claude', '.credentials.json'),
      JSON.stringify({ claudeAiOauth: { accessToken: 'oat' } }),
      'utf8',
    );
    const seen: Array<{ url: string; headers: Record<string, string> }> = [];
    vi.stubGlobal('fetch', async (url: string, init: { headers: Record<string, string> }) => {
      seen.push({ url, headers: init.headers });
      return { ok: true, json: async () => ({ data: [{ id: 'claude-opus-5-5', display_name: 'Opus 5.5' }] }) };
    });
    const savedOauth = process.env['CLAUDE_CODE_OAUTH_TOKEN'];
    const savedKey = process.env['ANTHROPIC_API_KEY'];
    const savedToken = process.env['ANTHROPIC_AUTH_TOKEN'];
    delete process.env['CLAUDE_CODE_OAUTH_TOKEN'];
    delete process.env['ANTHROPIC_API_KEY'];
    delete process.env['ANTHROPIC_AUTH_TOKEN'];
    try {
      const models = await CLAUDE_CONFIG.officialModels!.list({ homedir: home });
      expect(seen[0].url).toBe('https://api.anthropic.com/v1/models?limit=1000');
      expect(seen[0].headers['authorization']).toBe('Bearer oat');
      expect(seen[0].headers['anthropic-beta']).toBe('oauth-2025-04-20');
      expect(models).toEqual([{ id: 'claude-opus-5-5', name: 'Opus 5.5' }]);
    } finally {
      if (savedOauth === undefined) delete process.env['CLAUDE_CODE_OAUTH_TOKEN'];
      else process.env['CLAUDE_CODE_OAUTH_TOKEN'] = savedOauth;
      if (savedKey === undefined) delete process.env['ANTHROPIC_API_KEY'];
      else process.env['ANTHROPIC_API_KEY'] = savedKey;
      if (savedToken === undefined) delete process.env['ANTHROPIC_AUTH_TOKEN'];
      else process.env['ANTHROPIC_AUTH_TOKEN'] = savedToken;
      vi.unstubAllGlobals();
    }
  });

  it('托管键按当前值判：weave 的 statusLine 才算', () => {
    const weave = CLAUDE_CONFIG.managedKeys({
      $comment: 'Generated by weave',
      hooks: {},
      statusLine: { command: 'node "/p/.claude/helpers/statusline.cjs"' },
      env: { WEAVE_ENABLED: 'true' },
    });
    expect(weave).toEqual(['$comment', 'hooks', 'env.WEAVE_ENABLED', 'statusLine']);

    const own = CLAUDE_CONFIG.managedKeys({
      statusLine: { command: 'node /home/me/my-statusline.cjs' },
      env: { ANTHROPIC_BASE_URL: 'https://gw' },
    });
    expect(own).toEqual([]);
  });

  it('permissions 不当整键托管：用户自己的规则与 defaultMode 都算自己的', () => {
    expect(
      CLAUDE_CONFIG.managedKeys({
        permissions: { allow: ['Bash(git:*)'], defaultMode: 'bypassPermissions' },
      }),
    ).toEqual([]);
  });

  it('托管条目只报值里真在的那几条 weave 规则', () => {
    const entries = CLAUDE_CONFIG.managedEntries({
      permissions: {
        allow: ['Bash(git:*)', 'Bash(npm:*)'],
        deny: ['Read(./.env)', 'Read(./secrets/*)'],
      },
    });
    expect(entries).toEqual([
      { path: 'permissions.allow', entry: 'Bash(npm:*)' },
      { path: 'permissions.deny', entry: 'Read(./.env)' },
      { path: 'permissions.deny', entry: 'Read(./secrets/*)' },
    ]);
    expect(CLAUDE_CONFIG.managedEntries({ permissions: { allow: ['Bash(git:*)'] } })).toEqual([]);
  });

  it('enabledPlugins 只锁 weave 市场的键，其他市场的是用户自己的', () => {
    const entries = CLAUDE_CONFIG.managedEntries({
      enabledPlugins: {
        'weave-plugin-creator@weave': true,
        'figma@claude-plugins-official': false,
        'rust-analyzer-lsp@claude-plugins-official': true,
      },
    });
    expect(entries).toEqual([{ path: 'enabledPlugins', entry: 'weave-plugin-creator@weave' }]);
    expect(CLAUDE_CONFIG.managedKeys({ enabledPlugins: { 'figma@claude-plugins-official': true } })).toEqual([]);
  });

  it('gateway 子面：env 三键合并、user 档、configured 判读', () => {
    const gw = CLAUDE_CONFIG.gateway!;
    expect(gw.file).toBe('user');
    const out = gw.apply({
      view: { env: { OTHER: '1' }, model: 'keep' },
      baseUrl: 'https://gw',
      authToken: 'tk',
      model: 'claude-sonnet-5-5',
      wireFormat: 'anthropic',
    });
    expect(out.values.env).toEqual({
      OTHER: '1',
      ANTHROPIC_BASE_URL: 'https://gw',
      ANTHROPIC_AUTH_TOKEN: 'tk',
      ANTHROPIC_MODEL: 'claude-sonnet-5-5',
    });
    // 网关落盘同时跳过首开 onboarding（global 档浅合并写 hasCompletedOnboarding）
    expect(out.sideEffects).toEqual([{ file: 'global', values: { hasCompletedOnboarding: true } }]);
    expect(gw.configured({ env: { ANTHROPIC_BASE_URL: 'u', ANTHROPIC_API_KEY: 'k' } }).state).toBe('ok');
    expect(gw.configured({}).state).toBe('pending');
  });

  it('gateway apply 带 models 清单：五档槽位整组投影', () => {
    const gw = CLAUDE_CONFIG.gateway!;
    const out = gw.apply({
      view: { env: { ANTHROPIC_MODEL: 'old-default', ANTHROPIC_DEFAULT_SONNET_MODEL: 'old-sonnet' } },
      baseUrl: 'https://gw',
      authToken: 'tk',
      models: [
        { id: 'gw-a', tier: 'default' },
        { id: 'gw-o', tier: 'opus', name: 'Opus 5.5 via GW' },
      ],
      wireFormat: 'anthropic',
    });
    const env = out.values.env as Record<string, string>;
    expect(env.ANTHROPIC_MODEL).toBe('gw-a');
    expect(env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe('gw-o');
    // 展示名随档落 _MODEL_NAME（/model picker 行名）
    expect(env.ANTHROPIC_DEFAULT_OPUS_MODEL_NAME).toBe('Opus 5.5 via GW');
    // 整组替换：未填槽 = 删键（sonnet 原有键被清，haiku/fable 不出现）
    expect(env.ANTHROPIC_DEFAULT_SONNET_MODEL).toBeUndefined();
    expect(env.ANTHROPIC_DEFAULT_SONNET_MODEL_NAME).toBeUndefined();
    expect(env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBeUndefined();
    expect(env.ANTHROPIC_DEFAULT_FABLE_MODEL).toBeUndefined();
  });

  it('gateway apply：默认与子代理模型独立写入，清单缺子代理时删除旧值', () => {
    const gw = CLAUDE_CONFIG.gateway!;
    const view = { env: { CLAUDE_CODE_SUBAGENT_MODEL: 'old-subagent' } };
    const models = [
      { id: 'gw-default', tier: 'default' },
      { id: 'gw-subagent', tier: 'subagent' },
      { id: 'gw-sonnet', tier: 'sonnet', name: 'Sonnet via GW' },
    ];
    const applied = gw.apply({ view, baseUrl: 'https://gw', authToken: 'tk', models, wireFormat: 'anthropic' });
    const env = applied.values.env as Record<string, string>;
    expect(env.ANTHROPIC_MODEL).toBe('gw-default');
    expect(env.CLAUDE_CODE_SUBAGENT_MODEL).toBe('gw-subagent');
    expect(env.ANTHROPIC_DEFAULT_SONNET_MODEL_NAME).toBe('Sonnet via GW');
    expect(Object.keys(env)).not.toContain('ANTHROPIC_DEFAULT_SUBAGENT_MODEL');
    expect(Object.keys(env)).not.toContain('ANTHROPIC_DEFAULT_SUBAGENT_MODEL_NAME');

    const cleared = gw.apply({ view: applied.values, baseUrl: 'https://gw', authToken: 'tk', models: [], wireFormat: 'anthropic' });
    const clearedEnv = cleared.values.env as Record<string, string>;
    expect(clearedEnv.ANTHROPIC_MODEL).toBeUndefined();
    expect(clearedEnv.CLAUDE_CODE_SUBAGENT_MODEL).toBeUndefined();
    expect(clearedEnv.ANTHROPIC_DEFAULT_SONNET_MODEL_NAME).toBeUndefined();
  });

  it('gateway apply 带 models：展示名与 id 相同/缺省不落 _MODEL_NAME 键，残留旧名清掉', () => {
    const gw = CLAUDE_CONFIG.gateway!;
    const out = gw.apply({
      view: { env: { ANTHROPIC_DEFAULT_OPUS_MODEL_NAME: 'stale-name' } },
      baseUrl: 'https://gw',
      authToken: 'tk',
      models: [
        { id: 'gw-o', tier: 'opus', name: 'gw-o' },
        { id: 'gw-s', tier: 'sonnet', name: 'Sonnet via GW' },
      ],
      wireFormat: 'anthropic',
    });
    const env = out.values.env as Record<string, string>;
    expect(env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe('gw-o');
    expect(env.ANTHROPIC_DEFAULT_OPUS_MODEL_NAME).toBeUndefined();
    expect(env.ANTHROPIC_DEFAULT_SONNET_MODEL_NAME).toBe('Sonnet via GW');
  });

  it('gateway apply 带 models：无 tier 成员回落 default 槽', () => {
    const gw = CLAUDE_CONFIG.gateway!;
    const out = gw.apply({
      view: {},
      baseUrl: 'https://gw',
      authToken: 'tk',
      models: [{ id: 'plain-model' }],
      wireFormat: 'anthropic',
    });
    const env = out.values.env as Record<string, string>;
    expect(env.ANTHROPIC_MODEL).toBe('plain-model');
    expect(env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBeUndefined();
  });

  it('gateway apply 无 models（只 model 单值）：旧行为不变，别名键原样保留', () => {
    const gw = CLAUDE_CONFIG.gateway!;
    const out = gw.apply({
      view: { env: { ANTHROPIC_DEFAULT_SONNET_MODEL: 'keep-me' } },
      baseUrl: 'https://gw',
      authToken: 'tk',
      model: 'only-model',
      wireFormat: 'anthropic',
    });
    const env = out.values.env as Record<string, string>;
    expect(env.ANTHROPIC_MODEL).toBe('only-model');
    expect(env.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe('keep-me');
  });

  it('gateway reset：网关四键 + 五档别名键（含 _MODEL_NAME 展示名）全清', () => {
    const gw = CLAUDE_CONFIG.gateway!;
    const out = gw.reset({
      env: {
        ANTHROPIC_BASE_URL: 'u',
        ANTHROPIC_AUTH_TOKEN: 't',
        ANTHROPIC_MODEL: 'm',
        CLAUDE_CODE_SUBAGENT_MODEL: 's',
        ANTHROPIC_DEFAULT_OPUS_MODEL: 'o',
        ANTHROPIC_DEFAULT_OPUS_MODEL_NAME: 'Opus via GW',
        ANTHROPIC_DEFAULT_FABLE_MODEL: 'f',
        OTHER: 'keep',
      },
    });
    expect(out.values.env).toEqual({ OTHER: 'keep' });
  });

  it('permissions 子面：bypassPermissions 附带 skip 键，其他档不动它', () => {
    const perms = CLAUDE_CONFIG.permissions!;
    expect(perms.file).toBe('user');
    expect(perms.recommended).toBe('bypassPermissions');

    const full = perms.apply({ permissions: { allow: ['Bash(git:*)'] }, model: 'opus' }, 'bypassPermissions');
    expect(full.permissions).toEqual({ allow: ['Bash(git:*)'], defaultMode: 'bypassPermissions' });
    expect(full.skipDangerousModePermissionPrompt).toBe(true);

    const plain = perms.apply({ skipDangerousModePermissionPrompt: true }, 'acceptEdits');
    expect(plain.permissions).toEqual({ defaultMode: 'acceptEdits' });
    expect(plain.skipDangerousModePermissionPrompt).toBe(true);

    expect(perms.current(full)).toBe('bypassPermissions');
    expect(perms.current({ permissions: { defaultMode: 'weird' } })).toBeNull();
    expect(perms.current({})).toBeNull();
    expect(() => perms.apply({}, 'nope')).toThrow(/未知权限档/);
  });

  it('permissions reset：defaultMode + skip 键删净，用户 allow/deny 规则保留', () => {
    const perms = CLAUDE_CONFIG.permissions!;
    const out = perms.reset({
      permissions: { defaultMode: 'plan', allow: ['Bash(git:*)'], deny: ['Read(.env)'] },
      skipDangerousModePermissionPrompt: true,
      model: 'opus',
    });
    expect(out.permissions).toEqual({ allow: ['Bash(git:*)'], deny: ['Read(.env)'] });
    expect(out.skipDangerousModePermissionPrompt).toBeUndefined();
    expect(out.model).toBe('opus');

    const bare = perms.reset({ permissions: { defaultMode: 'plan' }, skipDangerousModePermissionPrompt: true });
    expect('permissions' in bare).toBe(false);
    expect('skipDangerousModePermissionPrompt' in bare).toBe(false);
  });
});

describe('ensureTrustAccepted（信任预写）', () => {
  let prevHome: string | undefined;
  let prevUserProfile: string | undefined;

  beforeEach(() => {
    prevHome = process.env.HOME;
    prevUserProfile = process.env.USERPROFILE;
  });

  afterEach(() => {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevUserProfile;
  });

  /** os.homedir() 在 win32 认 USERPROFILE、posix 认 HOME——两边都指过去。 */
  function pointHomeAt(dir: string): void {
    process.env.HOME = dir;
    process.env.USERPROFILE = dir;
  }

  const claudeJsonOf = (home: string): string => path.join(home, '.claude.json');

  it('未信任 → 写入 projects[正斜杠原大小写].hasTrustDialogAccepted=true，其余键原样保留', async () => {
    const home = tmpHome();
    pointHomeAt(home);
    fs.writeFileSync(
      claudeJsonOf(home),
      JSON.stringify({ model: 'opus', projects: { 'D:/Other/Proj': { allowedTools: ['Bash'] } } }),
      'utf8',
    );

    const project = path.join(home, 'My Proj');
    await ensureTrustAccepted(project);

    const after = JSON.parse(fs.readFileSync(claudeJsonOf(home), 'utf8')) as {
      model?: string;
      projects: Record<string, Record<string, unknown>>;
    };
    expect(after.model).toBe('opus');
    expect(after.projects['D:/Other/Proj']).toEqual({ allowedTools: ['Bash'] });
    // 键形 = path.resolve 归一成正斜杠、保留原大小写（claude 2.1.296 实测）
    const expectedKey = path.resolve(project).replace(/\\/g, '/');
    expect(after.projects[expectedKey]).toEqual({ hasTrustDialogAccepted: true });
  });

  it('projects 缺失/非对象 → 新建；文件缺失 → 从零建', async () => {
    const home = tmpHome();
    pointHomeAt(home);
    fs.writeFileSync(claudeJsonOf(home), '{"numProjects": 1}', 'utf8');
    await ensureTrustAccepted(path.join(home, 'p1'));

    const home2 = tmpHome();
    pointHomeAt(home2);
    await ensureTrustAccepted(path.join(home2, 'p2'));

    const a = JSON.parse(fs.readFileSync(claudeJsonOf(home), 'utf8')) as Record<string, unknown>;
    expect(a['numProjects']).toBe(1);
    expect(Object.keys(a['projects'] as object)).toHaveLength(1);
    const b = JSON.parse(fs.readFileSync(claudeJsonOf(home2), 'utf8')) as Record<string, unknown>;
    expect(Object.keys(b['projects'] as object)).toHaveLength(1);
  });

  it('已信任 → no-op（文件字节不动）', async () => {
    const home = tmpHome();
    pointHomeAt(home);
    const project = path.join(home, 'already');
    const key = path.resolve(project).replace(/\\/g, '/');
    const seeded = JSON.stringify({ projects: { [key]: { hasTrustDialogAccepted: true } } });
    fs.writeFileSync(claudeJsonOf(home), seeded, 'utf8');

    await ensureTrustAccepted(project);
    expect(fs.readFileSync(claudeJsonOf(home), 'utf8')).toBe(seeded);
  });

  it('坏 JSON → 抛错不写', async () => {
    const home = tmpHome();
    pointHomeAt(home);
    fs.writeFileSync(claudeJsonOf(home), '{oops', 'utf8');
    await expect(ensureTrustAccepted(path.join(home, 'p'))).rejects.toThrow(/不是合法 JSON/);
    expect(fs.readFileSync(claudeJsonOf(home), 'utf8')).toBe('{oops');
  });
});
