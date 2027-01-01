import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parse } from 'smol-toml';
import { CODEX_CONFIG, ensureTrustAccepted } from '../config.js';
import { CodexTomlCorruptError } from '../toml.js';

let home: string;
let project: string;

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), 'weave-codex-cfg-'));
  project = await mkdtemp(path.join(tmpdir(), 'weave-codex-proj-'));
  // codexHome() 无 home 参数时读 CODEX_HOME——本机装了 codex 就会读到真配置
  process.env.CODEX_HOME = home;
});

afterEach(async () => {
  delete process.env.CODEX_HOME;
  await rm(home, { recursive: true, force: true });
  await rm(project, { recursive: true, force: true });
});

// ctx 每次现取（beforeEach 会换临时目录，模块顶层求值会拿到旧值）
const userCtx = () => ({ projectPath: null, homedir: home });
const projCtx = () => ({ projectPath: project, homedir: home });
const userFile = () => path.join(home, '.codex', 'config.toml');
/** 预置一份 config.toml（.codex 目录一并建好）。 */
const seedUser = async (text: string): Promise<void> => {
  await mkdir(path.join(home, '.codex'), { recursive: true });
  await writeFile(userFile(), text);
};

describe('CODEX_CONFIG files/catalog', () => {
  it('两档：user（支持快照）+ project（不支持）', () => {
    const files = CODEX_CONFIG.files(userCtx());
    expect(files.map((f) => f.id)).toEqual(['user', 'project']);
    expect(files[0]!.profiles).toBe(true);
    expect(files[1]!.profiles).toBe(false);
    expect(files[0]!.path(userCtx())).toBe(userFile());
    expect(files[1]!.path(projCtx())).toBe(path.join(project, '.codex', 'config.toml'));
  });

  it('project 档剥掉 DENYLIST 键，user 档全量', () => {
    const user = CODEX_CONFIG.catalog('user');
    const proj = CODEX_CONFIG.catalog('project');
    expect(user.keys.some((k) => k.key === 'model_providers')).toBe(true);
    expect(proj.keys.some((k) => k.key === 'model_providers')).toBe(false);
    expect(proj.keys.some((k) => k.key === 'model')).toBe(true);
    expect(user.envVars).toEqual([]);
  });

  it('rawFormat 是 toml', () => {
    expect(CODEX_CONFIG.rawFormat).toBe('toml');
  });
});

describe('CODEX_CONFIG read/write', () => {
  it('文件不存在 → 空对象；写后能读回', async () => {
    expect(await CODEX_CONFIG.read('user', userCtx())).toEqual({});
    await CODEX_CONFIG.write('user', userCtx(), { model: 'gpt-5.2', approval_policy: 'never' });
    const values = await CODEX_CONFIG.read('user', userCtx());
    expect(values['model']).toBe('gpt-5.2');
    expect(values['approval_policy']).toBe('never');
  });

  it('写只动词表内的顶层键，未知键原样保留（write 是全量语义：values 缺的词表键会被删）', async () => {
    await seedUser('custom_unknown_key = "keep me"\nmodel = "gpt-5"\n[tui]\nnotifications = true\n');
    await CODEX_CONFIG.write('user', userCtx(), {
      model: 'gpt-5.2',
      tui: { notifications: true },
    });
    const text = await readFile(userFile(), 'utf-8');
    expect(text).toContain('custom_unknown_key = "keep me"');
    const values = await CODEX_CONFIG.read('user', userCtx());
    expect(values['model']).toBe('gpt-5.2');
    expect((values['tui'] as Record<string, unknown>)['notifications']).toBe(true);
  });

  it('删除词表键：values 里没有的顶层键从文件里消失', async () => {
    await seedUser('model = "gpt-5"\napproval_policy = "never"\n');
    await CODEX_CONFIG.write('user', userCtx(), { model: 'gpt-5' });
    const values = await CODEX_CONFIG.read('user', userCtx());
    expect(values['approval_policy']).toBeUndefined();
    expect(values['model']).toBe('gpt-5');
  });

  it('损坏的 TOML：读抛 CodexTomlCorruptError，写也拒', async () => {
    await seedUser('model = [unclosed\n');
    await expect(CODEX_CONFIG.read('user', userCtx())).rejects.toBeInstanceOf(CodexTomlCorruptError);
    await expect(CODEX_CONFIG.write('user', userCtx(), { model: 'x' })).rejects.toBeInstanceOf(
      CodexTomlCorruptError,
    );
  });

  it('project 档读写各自的 .codex/config.toml', async () => {
    await CODEX_CONFIG.write('project', projCtx(), { model: 'gpt-5-mini' });
    expect((await CODEX_CONFIG.read('project', projCtx()))['model']).toBe('gpt-5-mini');
    expect(await CODEX_CONFIG.read('user', userCtx())).toEqual({});
  });
});

describe('CODEX_CONFIG managedKeys', () => {
  it('weave 装的 MCP server 标出来；没有就不标', () => {
    expect(CODEX_CONFIG.managedKeys({})).toEqual([]);
    expect(CODEX_CONFIG.managedKeys({ mcp_servers: { weave: { command: 'npx' } } })).toEqual([
      'mcp_servers.weave',
    ]);
    expect(CODEX_CONFIG.managedKeys({ mcp_servers: { other: { command: 'x' } } })).toEqual([]);
  });

  it('managedEntries 恒空（两扇门写同一个值，不上锁）', () => {
    expect(CODEX_CONFIG.managedEntries({ plugins: { 'a@weave': { enabled: true } } })).toEqual([]);
  });
});

describe('CODEX_CONFIG gateway（网关子面）', () => {
  it('apply：写 model_providers[custom]（cc-switch 同表）+ model_provider=custom + model，清顶层旧路由键', () => {
    const gw = CODEX_CONFIG.gateway!;
    expect(gw.file).toBe('user');
    expect(gw.wireFormats.map((w) => w.id)).toEqual(['responses']);
    const out = gw.apply({
      view: {
        model_provider: 'openai',
        model: 'old',
        model_reasoning_effort: 'high',
        model_catalog_json: '/old.json',
        model_providers: { openai: { name: 'o' }, 'weave-gateway': { name: 'legacy' } },
      },
      baseUrl: 'https://gw',
      authToken: 'tok',
      model: 'gpt-5.5',
      wireFormat: 'responses',
    });
    expect(out.values.model_providers['custom']).toEqual({
      name: 'weave gateway',
      base_url: 'https://gw',
      wire_api: 'responses',
      requires_openai_auth: false,
      experimental_bearer_token: 'tok',
    });
    expect(out.values.model_providers['weave-gateway']).toBeUndefined();
    expect(out.values.model_provider).toBe('custom');
    expect(out.values.model).toBe('gpt-5.5');
    expect(out.values.model_reasoning_effort).toBeUndefined();
    expect(out.values.model_catalog_json).toBeUndefined();
    expect(out.values.model_providers.openai).toEqual({ name: 'o' });
  });

  it('configured：指针指向带 base_url 的自定义条目给 ok；缺指针 pending', () => {
    const gw = CODEX_CONFIG.gateway!;
    expect(
      gw.configured({ model_provider: 'custom', model_providers: { custom: { base_url: 'u' } } }).state,
    ).toBe('ok');
    const partial = gw.configured({ model_providers: { custom: { base_url: 'u' } } });
    expect(partial.state).toBe('pending');
  });

  it('wireFormat 恒写 responses（存量 chat 归一）；缺 baseUrl 原样返回', () => {
    const gw = CODEX_CONFIG.gateway!;
    const legacy = gw.apply({ view: {}, baseUrl: 'u', authToken: '', wireFormat: 'chat' });
    expect(legacy.values.model_providers['custom'].wire_api).toBe('responses');
    const unchanged = gw.apply({ view: { keep: 1 }, baseUrl: '', authToken: 'k', wireFormat: 'responses' });
    expect(unchanged.values).toEqual({ keep: 1 });
  });

  it('current：读 custom 条目 base_url 与 token', () => {
    const gw = CODEX_CONFIG.gateway!;
    const cur = gw.current({
      model_provider: 'custom',
      model_providers: { custom: { base_url: 'u', wire_api: 'responses', experimental_bearer_token: 't' } },
    });
    expect(cur).toEqual({ baseUrl: 'u', authToken: 't', wireFormat: 'responses' });
  });

  it('reset：删 model_provider 与顶层 provider 键，custom 表保留（旧会话分桶），清 legacy 表', () => {
    const gw = CODEX_CONFIG.gateway!;
    const out = gw.reset({
      model_provider: 'custom',
      model: 'ftm-flash',
      model_reasoning_effort: 'high',
      model_providers: {
        custom: { name: 'weave gateway', base_url: 'u', experimental_bearer_token: 't' },
        'weave-gateway': { base_url: 'legacy' },
        openai: { name: 'o' },
      },
    });
    expect(out.values.model_provider).toBeUndefined();
    expect(out.values.model).toBeUndefined();
    expect(out.values.model_reasoning_effort).toBeUndefined();
    expect(out.values.model_providers.custom).toEqual({
      name: 'weave gateway',
      base_url: 'u',
      experimental_bearer_token: 't',
    });
    expect(out.values.model_providers['weave-gateway']).toBeUndefined();
    expect(out.values.model_providers.openai).toEqual({ name: 'o' });
  });

  it('apply 带 models 清单（单值制）：tier=default 优先、否则首条；model 单值优先', () => {
    const gw = CODEX_CONFIG.gateway!;
    const byTier = gw.apply({
      view: {},
      baseUrl: 'u',
      authToken: '',
      models: [
        { id: 'first' },
        { id: 'dflt', tier: 'default' },
      ],
      wireFormat: 'responses',
    });
    expect(byTier.values.model).toBe('dflt');
    const byFirst = gw.apply({
      view: {},
      baseUrl: 'u',
      authToken: '',
      models: [{ id: 'first' }],
      wireFormat: 'responses',
    });
    expect(byFirst.values.model).toBe('first');
    const byModel = gw.apply({
      view: {},
      baseUrl: 'u',
      authToken: '',
      model: 'explicit',
      models: [{ id: 'first' }],
      wireFormat: 'responses',
    });
    expect(byModel.values.model).toBe('explicit');
  });
});

describe('CODEX_CONFIG 写盘保结构（TOML 行级编辑）', () => {
  it('新文件从零写 gateway：生成 [model_providers.custom] 节并能读回', async () => {
    const gw = CODEX_CONFIG.gateway!;
    const out = gw.apply({ view: {}, baseUrl: 'https://gw', authToken: 'tok', model: 'm1', wireFormat: 'responses' });
    await CODEX_CONFIG.write('user', userCtx(), out.values);
    const text = await readFile(userFile(), 'utf-8');
    expect(text).toContain('[model_providers.custom]');
    const read = await CODEX_CONFIG.read('user', userCtx());
    expect(read['model_provider']).toBe('custom');
    expect(read['model']).toBe('m1');
    expect((read['model_providers'] as Record<string, Record<string, unknown>>)['custom']!['experimental_bearer_token']).toBe('tok');
  });


  it('gateway 写盘保留注释、mcp_servers、projects、plugins 与其余 provider 表', async () => {
    await seedUser(
      [
        '# user comment',
        'model = "gpt-5"',
        'model_provider = "custom"',
        '',
        '[model_providers.custom]',
        '# keep comment',
        'name = "old"',
        'base_url = "https://old"',
        'wire_api = "responses"',
        'experimental_bearer_token = "old-tok"',
        '',
        '[mcp_servers.weave]',
        'url = "https://127.0.0.1:6420/mcp"',
        '',
        '[plugins."a@weave"]',
        'enabled = true',
        '',
        '[projects."d:\\repo"]',
        'trust_level = "trusted"',
        '',
      ].join('\n'),
    );
    const current = await CODEX_CONFIG.read('user', userCtx());
    const out = CODEX_CONFIG.gateway!.apply({
      view: current,
      baseUrl: 'https://new-gw',
      authToken: 'new-tok',
      model: 'ftm-flash',
      wireFormat: 'responses',
    });
    await CODEX_CONFIG.write('user', userCtx(), out.values);
    const text = await readFile(userFile(), 'utf-8');
    expect(text).toContain('# user comment');
    expect(text).toContain('# keep comment');
    expect(text).toContain('[mcp_servers.weave]');
    expect(text).toContain('[plugins."a@weave"]');
    expect(text).toContain('[projects."d:\\repo"]');
    const parsed = parse(text) as Record<string, Record<string, Record<string, unknown>>>;
    expect(parsed.model_provider).toBe('custom');
    expect(parsed.model).toBe('ftm-flash');
    expect(parsed.model_providers!.custom!.base_url).toBe('https://new-gw');
    expect(parsed.model_providers!.custom!.experimental_bearer_token).toBe('new-tok');
  });
});

describe('CODEX_CONFIG permissions（权限子面）', () => {
  const perms = CODEX_CONFIG.permissions!;

  it('档位 = approval_policy × sandbox_mode 键值对，对齐 Codex 自带三档', () => {
    expect(perms.file).toBe('user');
    expect(perms.recommended).toBe('fullAccess');
    const full = perms.apply({ model: 'keep' }, 'fullAccess');
    expect(full.approval_policy).toBe('never');
    expect(full.sandbox_mode).toBe('danger-full-access');
    expect(full.model).toBe('keep');

    const sandboxed = perms.apply({}, 'sandboxedAuto');
    expect(sandboxed.approval_policy).toBe('on-request');
    expect(sandboxed.sandbox_mode).toBe('workspace-write');

    const readOnly = perms.apply({}, 'readOnly');
    expect(readOnly.approval_policy).toBe('on-request');
    expect(readOnly.sandbox_mode).toBe('read-only');
    expect(() => perms.apply({}, 'nope')).toThrow(/未知权限档/);
  });

  it('current 双键联合判：对不上词表给 null', () => {
    expect(perms.current({ approval_policy: 'never', sandbox_mode: 'danger-full-access' })).toBe('fullAccess');
    expect(perms.current({ approval_policy: 'on-request', sandbox_mode: 'read-only' })).toBe('readOnly');
    expect(perms.current({ approval_policy: 'on-request', sandbox_mode: 'workspace-write' })).toBe('sandboxedAuto');
    expect(perms.current({ approval_policy: 'never', sandbox_mode: 'read-only' })).toBeNull();
    expect(perms.current({ approval_policy: 'never' })).toBeNull();
    expect(perms.current({})).toBeNull();
  });

  it('reset 删两键，其余键保留', () => {
    const out = perms.reset({ approval_policy: 'never', sandbox_mode: 'read-only', model: 'gpt-5' });
    expect(out).toEqual({ model: 'gpt-5' });
  });
});

describe('CODEX_CONFIG models', () => {
  it('没配 model_catalog_json → 诚实回空', async () => {
    const r = await CODEX_CONFIG.models({ values: {} });
    expect(r.models).toEqual([]);
    expect(r.credential).toBe('none');
  });

  it('配了就读文件里的 models 数组（slug/display_name）', async () => {
    const catalogFile = path.join(home, 'catalog.json');
    await writeFile(
      catalogFile,
      JSON.stringify({
        models: [
          { slug: 'gpt-5.2', display_name: 'GPT-5.2', description: 'flagship' },
          { slug: 'o5', display_name: 'O5' },
        ],
      }),
    );
    const r = await CODEX_CONFIG.models({ values: { model_catalog_json: catalogFile } });
    expect(r.models.map((m) => m.id)).toEqual(['gpt-5.2', 'o5']);
    expect(r.models[0]!.name).toBe('GPT-5.2');
  });

  it('相对路径按 CODEX_HOME 解析（对齐 codex-rs AbsolutePathBufGuard）', async () => {
    await mkdir(path.join(home, '.codex'), { recursive: true });
    await writeFile(
      path.join(home, '.codex', 'cc-switch-model-catalog.json'),
      JSON.stringify({ models: [{ slug: 'rel-model' }] }),
    );
    const r = await CODEX_CONFIG.models({
      values: { model_catalog_json: 'cc-switch-model-catalog.json' },
      homedir: home,
    });
    expect(r.models.map((m) => m.id)).toEqual(['rel-model']);
  });

  it('~ 前缀展开到用户主目录', async () => {
    await mkdir(path.join(home, '.codex'), { recursive: true });
    await writeFile(
      path.join(home, '.codex', 'tilde-catalog.json'),
      JSON.stringify({ models: [{ slug: 'tilde-model' }] }),
    );
    const r = await CODEX_CONFIG.models({
      values: { model_catalog_json: '~/.codex/tilde-catalog.json' },
      homedir: home,
    });
    expect(r.models.map((m) => m.id)).toEqual(['tilde-model']);
  });

  it('文件缺失/坏 JSON → 明确报错', async () => {
    await expect(
      CODEX_CONFIG.models({ values: { model_catalog_json: path.join(home, 'nope.json') } }),
    ).rejects.toThrow('读不到');
    const bad = path.join(home, 'bad.json');
    await writeFile(bad, '{oops');
    await expect(CODEX_CONFIG.models({ values: { model_catalog_json: bad } })).rejects.toThrow(
      '不是合法 JSON',
    );
  });

  it('自定义网关优先走 /v1/models（data[] 与 models[] 都能解析）', async () => {
    const seen: Array<{ url: string; headers: Record<string, string> }> = [];
    vi.stubGlobal('fetch', async (url: string, init: { headers: Record<string, string> }) => {
      seen.push({ url, headers: init.headers });
      return { ok: true, json: async () => ({ models: [{ slug: 'gpt-5.6' }] }) };
    });
    try {
      const r = await CODEX_CONFIG.models({
        values: {},
        baseUrl: 'https://gw.example',
        authToken: 'tok',
      });
      expect(seen[0].url).toBe('https://gw.example/v1/models');
      expect(seen[0].headers['authorization']).toBe('Bearer tok');
      expect(r.models).toEqual([{ id: 'gpt-5.6' }]);
      expect(r.credential).toBe('ok');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('官方模型失败回落本机 models_cache.json（过滤 hide）', async () => {
    await mkdir(path.join(home, '.codex'), { recursive: true });
    await writeFile(
      path.join(home, '.codex', 'auth.json'),
      JSON.stringify({ tokens: { access_token: 'at', account_id: 'acct' } }),
    );
    await writeFile(
      path.join(home, '.codex', 'models_cache.json'),
      JSON.stringify({
        models: [
          { slug: 'gpt-local', display_name: 'GPT Local' },
          { slug: 'hidden-model', visibility: 'hide' },
        ],
      }),
    );
    vi.stubGlobal('fetch', async () => ({ ok: false, status: 500, text: async () => 'boom' }));
    try {
      const models = await CODEX_CONFIG.officialModels!.list({ homedir: home });
      expect(models).toEqual([{ id: 'gpt-local', name: 'GPT Local' }]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('官方模型：ChatGPT OAuth 端点（client_version/账户头/响应 models[]）', async () => {
    await mkdir(path.join(home, '.codex'), { recursive: true });
    await writeFile(
      path.join(home, '.codex', 'auth.json'),
      JSON.stringify({ tokens: { access_token: 'at', account_id: 'acct' } }),
    );
    const seen: Array<{ url: string; headers: Record<string, string> }> = [];
    vi.stubGlobal('fetch', async (url: string, init: { headers: Record<string, string> }) => {
      seen.push({ url, headers: init.headers });
      return {
        ok: true,
        json: async () => ({ models: [{ slug: 'gpt-6.2-astra', display_name: 'GPT-6.2 Astra' }, { slug: 'gpt-5.5' }] }),
      };
    });
    try {
      const models = await CODEX_CONFIG.officialModels!.list({ homedir: home });
      expect(seen[0].url).toBe('https://chatgpt.com/backend-api/codex/models?client_version=0.169.0');
      expect(seen[0].headers['authorization']).toBe('Bearer at');
      expect(seen[0].headers['chatgpt-account-id']).toBe('acct');
      expect(seen[0].headers['originator']).toBe('codex_cli_rs');
      expect(models).toEqual([
        { id: 'gpt-5.5' },
        { id: 'gpt-6.2-astra', name: 'GPT-6.2 Astra' },
      ]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('CODEX_CONFIG parseRaw/serializeRaw', () => {
  it('TOML 文本 ↔ 值对象往返', () => {
    const text = 'model = "gpt-5"\n[sandbox_workspace_write]\nnetwork_access = true\n';
    const values = CODEX_CONFIG.parseRaw(text);
    expect(values['model']).toBe('gpt-5');
    const back = CODEX_CONFIG.serializeRaw(values);
    expect(CODEX_CONFIG.parseRaw(back)).toEqual(values);
  });

  it('serializeRaw 产出合法 TOML 且 Windows 路径不被吃', () => {
    const text = CODEX_CONFIG.serializeRaw({
      model: 'gpt-5',
      projects: { 'd:\\a b': { trust_level: 'trusted' } },
    });
    expect(CODEX_CONFIG.parseRaw(text)).toEqual({
      model: 'gpt-5',
      projects: { 'd:\\a b': { trust_level: 'trusted' } },
    });
  });

  it('非表顶层（数组/标量）parseRaw 拒绝', () => {
    expect(() => CODEX_CONFIG.parseRaw('[1, 2]')).toThrow();
  });
});

describe('ensureTrustAccepted（信任预写）', () => {
  // 文件级 beforeEach 把 CODEX_HOME 指到 home；ensureTrustAccepted 走 codexHome()
  // 无参路径（CODEX_HOME 本身即 codex home），对齐 CODEX_CONFIG 的 home/.codex 约定
  beforeEach(() => {
    process.env.CODEX_HOME = path.join(home, '.codex');
  });

  // win32 下 codex 的 projects 键 = 全小写 + 反斜杠（0.164 实测）；测试里构造
  // 期望键用同一归一，避免模板串里手写反斜杠
  const norm = (dir: string): string =>
    process.platform === 'win32' ? dir.toLowerCase().replaceAll('/', '\\') : dir;
  const bs = String.fromCharCode(92);

  it('空文件 → 新建 [projects.<归一键>] trust_level="trusted"', async () => {
    await ensureTrustAccepted(project);
    const text = await readFile(userFile(), 'utf-8');
    const parsed = parse(text) as { projects: Record<string, { trust_level: string }> };
    // 反斜杠路径作为单个键存活（写入器出 basic string 转义形，与 codex 自写的
    // literal string 解析等价）
    expect(parsed.projects[norm(project)]).toEqual({ trust_level: 'trusted' });
    expect(text).toContain('[projects.');
  });

  it('已有 projects 节：沿用既有键形（异形键不另造一份）', async () => {
    // codex 自己写过的键可能是混合大小写——weave 按等值（忽略大小写/分隔符）找到它
    const mixed = process.platform === 'win32' ? `D:${bs}Mixed${bs}Case` : '/Mixed/Case';
    await seedUser(`# user comment\n[projects.'${mixed}']\nother_key = 1\n`);
    const target = process.platform === 'win32' ? `d:${bs}mixed${bs}case` : '/mixed/case';

    await ensureTrustAccepted(target);

    const text = await readFile(userFile(), 'utf-8');
    const parsed = parse(text) as { projects: Record<string, Record<string, unknown>> };
    expect(Object.keys(parsed.projects)).toEqual([mixed]);
    expect(parsed.projects[mixed]).toEqual({ other_key: 1, trust_level: 'trusted' });
    expect(text).toContain('# user comment');
  });

  it('已 trusted → no-op（文件字节不动）', async () => {
    const key = norm(project);
    await seedUser(`[projects.'${key}']\ntrust_level = "trusted"\n`);
    const before = await readFile(userFile(), 'utf-8');
    await ensureTrustAccepted(project);
    expect(await readFile(userFile(), 'utf-8')).toBe(before);
  });

  it('坏 TOML → 抛 CodexTomlCorruptError 不写', async () => {
    await seedUser('model = [unclosed\n');
    await expect(ensureTrustAccepted(project)).rejects.toBeInstanceOf(CodexTomlCorruptError);
    expect(await readFile(userFile(), 'utf-8')).toBe('model = [unclosed\n');
  });
});
