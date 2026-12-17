import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { builtinRulesRoot } from '@weavecode/templates';
import { DatabaseSync } from 'node:sqlite';
import { openDatabase } from '../../db/db.js';
import { ProjectRepository, type ProjectRow } from '../../repositories/projects.js';
import { HookRuleRepository } from '../../repositories/hook-rules.js';
import { HookDispatchRepository } from '../../repositories/hook-dispatches.js';
import { HookEventRepository } from '../../repositories/hook-events.js';
import { SessionRepository } from '../../repositories/sessions.js';
import { PluginStateRepository } from '../../repositories/plugin-states.js';
import { HookRuleRegistry } from '../registry.js';
import { HookEventBus } from '../bus.js';
import { HookDispatcher } from '../dispatcher.js';
import { WeavePluginLoader } from '../plugin-loader.js';
import { setDaemonSettingsDb, writeDaemonSettings } from '../../daemon/settings.js';

async function writePlugin(
  root: string,
  dirName: string,
  manifest: unknown,
  files: Record<string, string> = {},
): Promise<string> {
  const dir = path.join(root, dirName);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'weave-plugin.json'), JSON.stringify(manifest, null, 2));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, content);
  }
  return dir;
}

const BASE_MANIFEST = {
  manifestVersion: 1,
  id: 'doc-update-check',
  name: '文档更新检查',
  version: '1.0.0',
  rules: ['rules.json'],
};

const BASE_RULES = [
  {
    name: '文档更新检查',
    priority: 10,
    source: { kind: 'hook-event', harness: 'claude', event: 'PostToolUse' },
    filter: { toolNames: ['Edit', 'Write'], pathGlobs: ['**/*.md'] },
    handler: { type: 'inject', template: '@file:prompts/check.md' },
  },
];

describe('WeavePluginLoader', () => {
  let db: DatabaseSync;
  let rules: HookRuleRepository;
  let registry: HookRuleRegistry;
  let states: PluginStateRepository;
  let loader: WeavePluginLoader;
  let root: string;

  beforeEach(async () => {
    db = openDatabase(':memory:');
    rules = new HookRuleRepository(db);
    registry = new HookRuleRegistry(rules);
    states = new PluginStateRepository(db);
    loader = new WeavePluginLoader({ rules, registry, states });
    root = await mkdtemp(path.join(tmpdir(), 'weave-plugins-'));
  });

  afterEach(async () => {
    db.close();
    await rm(root, { recursive: true, force: true });
  });

  it('合法插件：规则入库（origin/pluginId/稳定 id）+ @file: 模板内联 + 候选可命中', async () => {
    await writePlugin(root, 'doc-update-check', BASE_MANIFEST, {
      'rules.json': JSON.stringify(BASE_RULES),
      'prompts/check.md': '检查文档一致性 {file}',
    });

    const loaded = await loader.loadRoot(root, 'user', null);
    expect(loaded).toHaveLength(1);
    expect(loaded[0]).toMatchObject({ id: 'doc-update-check', status: 'active', ruleCount: 1 });

    const list = rules.list();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      id: 'plugin:doc-update-check:0',
      origin: 'plugin',
      pluginId: 'doc-update-check',
      projectId: null,
      enabled: true,
    });
    // @file: 已内联为文本
    expect(list[0].handler.type).toBe('inject');
    if (list[0].handler.type === 'inject') {
      expect(list[0].handler.template).toContain('检查文档一致性');
    }
    // registry 已 reload，事件候选可命中
    expect(registry.candidates('PostToolUse').map((r) => r.id)).toEqual(['plugin:doc-update-check:0']);
    expect(registry.candidates('Stop')).toHaveLength(0);
  });

  it('重复加载（模拟热重载）：规则 upsert 不重复，用户改过的 enabled 被保留', async () => {
    await writePlugin(root, 'doc-update-check', BASE_MANIFEST, {
      'rules.json': JSON.stringify(BASE_RULES),
      'prompts/check.md': 'x {file}',
    });
    await loader.loadRoot(root, 'user', null);

    // 用户在 dashboard 关掉该规则
    rules.setEnabled('plugin:doc-update-check:0', false);

    // 插件文件更新后重载（同 manifest，模板文案变了）
    await writePlugin(root, 'doc-update-check', BASE_MANIFEST, {
      'rules.json': JSON.stringify(BASE_RULES),
      'prompts/check.md': '新文案 {file}',
    });
    const loader2 = new WeavePluginLoader({ rules, registry, states });
    const loaded = await loader2.loadRoot(root, 'user', null);

    expect(loaded[0].status).toBe('active');
    const list = rules.list();
    expect(list).toHaveLength(1); // upsert 不产生重复行
    expect(list[0].enabled).toBe(false); // 用户开关保留
    if (list[0].handler.type === 'inject') {
      expect(list[0].handler.template).toContain('新文案'); // 定义字段已更新
    }
  });

  it('manifest 校验失败 / 未知 requires 事件 / 坏规则 → rejected 且不入库', async () => {
    await writePlugin(root, 'bad-manifest', { ...BASE_MANIFEST, id: 'BAD ID' });
    await writePlugin(root, 'bad-event', { ...BASE_MANIFEST, id: 'bad-event', requires: { events: ['Nope'] } });
    await writePlugin(root, 'bad-rules', { ...BASE_MANIFEST, id: 'bad-rules' }, {
      'rules.json': JSON.stringify([{ name: '' }]),
    });
    await writePlugin(root, 'good', { ...BASE_MANIFEST, id: 'good' }, {
      'rules.json': JSON.stringify(BASE_RULES),
      'prompts/check.md': 'ok {file}',
    });

    const loaded = await loader.loadRoot(root, 'user', null);
    const byId = new Map(loaded.map((p) => [p.id, p]));
    expect(byId.get('bad-manifest')?.status).toBe('rejected');
    expect(byId.get('bad-event')?.status).toBe('rejected');
    expect(byId.get('bad-rules')?.status).toBe('rejected');
    expect(byId.get('good')?.status).toBe('active');
    // 只有 good 的规则入库
    expect(rules.list()).toHaveLength(1);
    expect(rules.list()[0].pluginId).toBe('good');
  });

  it('路径穿越：manifest entry 越出插件目录 → rejected', async () => {
    await writePlugin(root, 'escape', { ...BASE_MANIFEST, id: 'escape', rules: ['../../../etc/passwd.json'] });
    const loaded = await loader.loadRoot(root, 'user', null);
    expect(loaded[0].status).toBe('rejected');
    expect(loaded[0].error).toContain('越出');
    expect(rules.list()).toHaveLength(0);
  });

  it('内置命名空间 weave- 前缀保留给预设：user 档根的同名插件 rejected', async () => {
    await writePlugin(root, 'weave-presets', { ...BASE_MANIFEST, id: 'weave-presets' }, {
      'rules.json': JSON.stringify(BASE_RULES),
      'prompts/check.md': 'x',
    });
    const loaded = await loader.loadRoot(root, 'user', null);
    expect(loaded[0].status).toBe('rejected');
    expect(loaded[0].error).toContain('命名空间');
  });

  it('传输介质扩展点⑧：合法 entry 进读面（键带插件命名空间），坏 entry 整插件 rejected', async () => {
    const MEDIUM = `export default { create(options) { return { readText: async () => '', writeText: async () => {} }; } };`;
    await writePlugin(root, 'with-medium', {
      ...BASE_MANIFEST,
      id: 'with-medium',
      rules: [],
      transferMediums: [{ id: 'guestinfo', label: '测试介质', entry: 'medium.mjs' }],
    }, { 'medium.mjs': MEDIUM });
    await writePlugin(root, 'bad-medium', {
      ...BASE_MANIFEST,
      id: 'bad-medium',
      rules: [],
      transferMediums: [{ id: 'ghost', label: '缺文件', entry: 'missing.mjs' }],
    });
    await loader.loadRoot(root, 'user', null);
    const mediums = loader.listTransferMediums();
    const mine = mediums.find((m) => m.pluginId === 'with-medium');
    expect(mine).toBeDefined();
    expect(mine).toMatchObject({ key: 'with-medium:guestinfo', mediumId: 'guestinfo', label: '测试介质' });
    // 动态 import 真能产出板（create 走通）
    const { pathToFileURL } = await import('node:url');
    const mod = await import(pathToFileURL(mine!.entry).href);
    const board = mod.default.create({});
    expect(typeof board.readText).toBe('function');
    // 坏 entry → 整插件 rejected 且不进介质读面
    expect(loader.list().find((p) => p.id === 'bad-medium')?.status).toBe('rejected');
    expect(mediums.find((m) => m.pluginId === 'bad-medium')).toBeUndefined();
  });

  it('重复 id（两个不同目录同 id）：后者 rejected', async () => {
    await writePlugin(root, 'a', { ...BASE_MANIFEST, id: 'same-id' }, {
      'rules.json': JSON.stringify(BASE_RULES),
      'prompts/check.md': 'x',
    });
    await writePlugin(root, 'b', { ...BASE_MANIFEST, id: 'same-id' }, {
      'rules.json': JSON.stringify(BASE_RULES),
      'prompts/check.md': 'x',
    });
    const loaded = await loader.loadRoot(root, 'user', null);
    const statuses = loaded.map((p) => p.status).sort();
    expect(statuses).toEqual(['active', 'rejected']);
    expect(rules.list()).toHaveLength(1); // 只有第一个注册
  });

  it('plugin_states disabled：插件加载为 disabled 且规则级联关闭', async () => {
    await writePlugin(root, 'doc-update-check', BASE_MANIFEST, {
      'rules.json': JSON.stringify(BASE_RULES),
      'prompts/check.md': 'x',
    });
    states.setEnabled('doc-update-check', false);

    const loaded = await loader.loadRoot(root, 'user', null);
    expect(loaded[0].status).toBe('disabled');
    expect(rules.list()[0].enabled).toBe(false);
    expect(registry.candidates('PostToolUse')).toHaveLength(0);
  });

  it('自定义 handler：dynamic import 成功注册，execute 可经 PluginHost 查询', async () => {
    await writePlugin(
      root,
      'with-handler',
      {
        ...BASE_MANIFEST,
        id: 'with-handler',
        handlers: [{ type: 'doc-lint', entry: 'handler.mjs' }],
        rules: [],
      },
      {
        'handler.mjs': 'export default { type: "doc-lint", execute: () => ({ prompt: "hi" }) };',
      },
    );
    const loaded = await loader.loadRoot(root, 'user', null);
    expect(loaded[0].status).toBe('active');
    const impl = loader.getHandler('with-handler', 'doc-lint');
    expect(impl).toBeDefined();
    expect(await impl!.execute({} as never)).toEqual({ prompt: 'hi' });
    expect(loader.getConfig('with-handler')).toEqual({});
  });

  it('handler 缺 execute / type 不符 → 整插件 rejected', async () => {
    await writePlugin(
      root,
      'broken-handler',
      {
        ...BASE_MANIFEST,
        id: 'broken-handler',
        handlers: [{ type: 'x', entry: 'handler.mjs' }],
        rules: [],
      },
      { 'handler.mjs': 'export default { type: "x" };' },
    );
    const loaded = await loader.loadRoot(root, 'user', null);
    expect(loaded[0].status).toBe('rejected');
    expect(loaded[0].error).toContain('execute');
  });
  it('插件目录被移除 → 重载时规则级联删除、handler 卸载', async () => {
    await writePlugin(
      root,
      'doomed',
      { ...BASE_MANIFEST, id: 'doomed', handlers: [{ type: 'x', entry: 'handler.mjs' }], rules: ['rules.json'] },
      {
        'rules.json': JSON.stringify(BASE_RULES),
        'prompts/check.md': 'x {file}',
        'handler.mjs': 'export default { type: "x", execute: () => ({}) };',
      },
    );
    const first = await loader.loadRoot(root, 'user', null);
    expect(first.find((p) => p.id === 'doomed')?.status).toBe('active');
    expect(rules.listByPlugin('doomed')).toHaveLength(1);
    expect(loader.getHandler('doomed', 'x')).toBeDefined();

    // 删除目录 → 重载（同一 loader，模拟热重载）
    await rm(path.join(root, 'doomed'), { recursive: true, force: true });
    await loader.loadRoot(root, 'user', null);

    expect(loader.list().find((p) => p.id === 'doomed')).toBeUndefined();
    expect(rules.listByPlugin('doomed')).toHaveLength(0);
    expect(loader.getHandler('doomed', 'x')).toBeUndefined();
    expect(registry.candidates('PostToolUse')).toHaveLength(0);
  });

  it('setPluginEnabled：级联启停规则 + plugin_states 落库 + rejected 保持 rejected', async () => {
    await writePlugin(root, 'doc-update-check', BASE_MANIFEST, {
      'rules.json': JSON.stringify(BASE_RULES),
      'prompts/check.md': 'x {file}',
    });
    await loader.loadRoot(root, 'user', null);

    expect(loader.setPluginEnabled('doc-update-check', false)).toBe(true);
    expect(loader.list().find((p) => p.id === 'doc-update-check')?.status).toBe('disabled');
    expect(rules.list()[0]!.enabled).toBe(false);
    expect(states.get('doc-update-check')?.enabled).toBe(false);

    expect(loader.setPluginEnabled('doc-update-check', true)).toBe(true);
    expect(loader.list().find((p) => p.id === 'doc-update-check')?.status).toBe('active');
    expect(rules.list()[0]!.enabled).toBe(true);

    expect(loader.setPluginEnabled('nonexistent', true)).toBe(false);
  });

  it('扫描根里混文件条目（installed.json/sources.json）不产幽灵 rejected', async () => {
    await writePlugin(root, 'doc-update-check', BASE_MANIFEST, {
      'rules.json': JSON.stringify(BASE_RULES),
      'prompts/check.md': 'x {file}',
    });
    // installer 与插件同根写清单（globalPluginRoot() = getPluginsDir()）
    await writeFile(path.join(root, 'installed.json'), '[]');
    await writeFile(path.join(root, 'sources.json'), '{"indexes":[]}');

    const loaded = await loader.loadRoot(root, 'user', null);
    expect(loaded.map((p) => p.id)).toEqual(['doc-update-check']);
    expect(loader.list().find((p) => p.id === 'installed.json')).toBeUndefined();
    expect(loader.list().every((p) => p.status === 'active')).toBe(true);
    expect(rules.list()).toHaveLength(1);
  });

  it('文件条目在先、多轮重扫（installer 写清单触发 reloadAll）不误删已注册插件', async () => {
    await writeFile(path.join(root, 'installed.json'), '[]');
    await writePlugin(root, 'doc-update-check', BASE_MANIFEST, {
      'rules.json': JSON.stringify(BASE_RULES),
      'prompts/check.md': 'x {file}',
    });
    await loader.loadRoot(root, 'user', null);
    // 第二轮：installer 覆写清单 → 热重载路径重扫同根
    await writeFile(path.join(root, 'installed.json'), '[{"id":"doc-update-check"}]');
    await loader.loadRoot(root, 'user', null);

    const info = loader.list().find((p) => p.id === 'doc-update-check');
    expect(info?.status).toBe('active');
    expect(rules.listByPlugin('doc-update-check')).toHaveLength(1);
  });
});

describe('内置规则包（仓内 rules/，随 @weavecode/templates 发货）', () => {
  let db: DatabaseSync;
  let rules: HookRuleRepository;
  let registry: HookRuleRegistry;
  let states: PluginStateRepository;
  let loader: WeavePluginLoader;

  beforeEach(() => {
    db = openDatabase(':memory:');
    rules = new HookRuleRepository(db);
    registry = new HookRuleRegistry(rules);
    states = new PluginStateRepository(db);
    loader = new WeavePluginLoader({ rules, registry, states });
  });

  afterEach(() => {
    db.close();
  });

  it('三个预设全部加载成功，origin=builtin，默认禁用不产生候选，启用后可命中', async () => {
    const presetsDir = builtinRulesRoot();
    const loaded = await loader.loadRoot(presetsDir, 'builtin', null);

    expect(loaded.map((p) => p.id).sort()).toEqual([
      'weave-cross-project-touch',
      'weave-doc-update-check',
      'weave-stop-summary',
    ]);
    expect(loaded.every((p) => p.status === 'active' && p.error === undefined)).toBe(true);

    // 规则入库：origin/命名空间/默认禁用
    const list = rules.list();
    expect(list).toHaveLength(3);
    expect(list.every((r) => r.origin === 'builtin')).toBe(true);
    expect(list.every((r) => r.pluginId?.startsWith('weave-'))).toBe(true);
    expect(list.every((r) => r.enabled === false)).toBe(true);
    expect(registry.candidates('PostToolUse')).toHaveLength(0); // 默认禁用 = 无候选

    // 用户启用 → 候选出现且 @file: 模板已内联
    const docRule = list.find((r) => r.pluginId === 'weave-doc-update-check')!;
    rules.setEnabled(docRule.id, true);
    registry.load();
    const candidates = registry.candidates('PostToolUse');
    expect(candidates.map((r) => r.id)).toEqual([docRule.id]);
    if (docRule.handler.type === 'inject') {
      expect(docRule.handler.template).toContain('文档一致性检查');
      expect(docRule.handler.template).toContain('{file}');
    }
  });

  it('预设规则引用的 handler 事件与 filter 符合规范（inject 均在白名单事件上）', async () => {
    const presetsDir = builtinRulesRoot();
    await loader.loadRoot(presetsDir, 'builtin', null);
    for (const rule of rules.list()) {
      if (rule.handler.type === 'inject') {
        expect(rule.source.kind).toBe('hook-event');
        if (rule.source.kind === 'hook-event') {
          expect(rule.source.harness).toBe('claude');
          expect(['PostToolUse', 'UserPromptSubmit', 'SessionStart', 'Stop', 'SubagentStop']).toContain(
            rule.source.event,
          );
        }
      }
    }
  });
});

describe('hook_rules 旧库升级（origin/plugin_id 列兜底）', () => {
  it('对缺列旧库 openDatabase 迁移列并建 plugin 索引（回归 no such column: plugin_id）', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'weave-db-mig-'));
    const dbPath = path.join(dir, 'weave.db');
    try {
      // 用 D3.1 之前的旧 schema 建库：无 origin/plugin_id 列、无对应索引
      const old = new DatabaseSync(dbPath);
      old.exec(`
        CREATE TABLE hook_rules (
          id         TEXT PRIMARY KEY,
          name       TEXT NOT NULL,
          enabled    INTEGER NOT NULL DEFAULT 1,
          priority   INTEGER NOT NULL DEFAULT 0,
          project_id INTEGER,
          source     TEXT NOT NULL,
          filter     TEXT NOT NULL DEFAULT '{}',
          handler    TEXT NOT NULL,
          timeout_ms INTEGER NOT NULL DEFAULT 10000,
          record     INTEGER NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
      `);
      old.close();

      // 回归锚点：SCHEMA 遇缺列旧库不能在建 plugin 索引时报
      // `no such column: plugin_id`（索引须推迟到迁移补列之后）
      const db2 = openDatabase(dbPath);
      const projects = new ProjectRepository(db2);
      const project = projects.register({ path: 'D:\\x', name: 'x', token: 't', source: 'init' });
      const rulesRepo = new HookRuleRepository(db2);
      const rule = rulesRepo.create({
        name: 'r',
        projectId: project.id,
        source: { kind: 'hook-event', harness: 'claude', event: 'Stop' },
        handler: { type: 'log' },
      });
      expect(rule.origin).toBe('user');
      expect(rule.pluginId).toBeNull();
      const cols = db2
        .prepare('PRAGMA table_info(hook_rules)')
        .all()
        .map((r) => String((r as { name: string }).name));
      expect(cols).toContain('origin');
      expect(cols).toContain('plugin_id');
      const indexes = db2
        .prepare('PRAGMA index_list(hook_rules)')
        .all()
        .map((r) => String((r as { name: string }).name));
      expect(indexes).toContain('idx_hook_rules_plugin');
      db2.close();

      // 幂等：二次打开不再迁移也不报错
      const db3 = openDatabase(dbPath);
      db3.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('AI 生成验收：changelog-reminder（按 docs/PLUGIN-SPEC.md 生成的规范外新插件）', () => {
  let db: DatabaseSync;
  let rules: HookRuleRepository;
  let registry: HookRuleRegistry;
  let loader: WeavePluginLoader;
  let dispatcher: HookDispatcher;
  let hookEvents: HookEventRepository;
  let project: ProjectRow;

  const fixturesDir = fileURLToPath(new URL('./fixtures/', import.meta.url));

  beforeEach(async () => {
    // dispatcher 读 daemon 总开关——注入内存库隔离真实用户配置
    setDaemonSettingsDb(openDatabase(':memory:'));
    await writeDaemonSettings({
      terminal: { preset: 'auto', customCommand: '' },
      locale: 'zh-CN',
      hooks: { enabled: true },
    });
    db = openDatabase(':memory:');
    const projects = new ProjectRepository(db);
    project = projects.register({ path: 'D:\\ai-gen', name: 'ai', token: 't', source: 'init' });
    rules = new HookRuleRepository(db);
    registry = new HookRuleRegistry(rules);
    hookEvents = new HookEventRepository(db);
    loader = new WeavePluginLoader({
      rules,
      registry,
      states: new PluginStateRepository(db),
    });
    const loaded = await loader.loadRoot(fixturesDir, 'user', null);
    expect(loaded.find((p) => p.id === 'changelog-reminder')?.status).toBe('active');

    dispatcher = new HookDispatcher({
      registry,
      dispatches: new HookDispatchRepository(db),
      bus: new HookEventBus(),
      projects,
      sessions: new SessionRepository(db),
      plugins: loader,
    });
    (globalThis as Record<string, unknown>).__changelogReminderEvents = [];
  });

  afterEach(() => {
    setDaemonSettingsDb(null);
    db.close();
    delete (globalThis as Record<string, unknown>).__changelogReminderEvents;
  });

  it('规范冒烟：manifest/规则/@file 模板/订阅入口全部通过（9 项清单）', () => {
    const list = rules.listByPlugin('changelog-reminder');
    expect(list).toHaveLength(2);
    const inject = list.find((r) => r.handler.type === 'inject');
    expect(inject).toBeDefined();
    if (inject!.handler.type === 'inject') {
      expect(inject!.handler.template).toContain('Keep a Changelog'); // @file: 已内联
      expect(inject!.handler.template).toContain('{file}'); // 模板变量保留
    }
    expect(loader.getConfig('changelog-reminder')).toEqual({ severity: 'minor' });
  });

  it('命中注入（PostToolUse + package.json）+ manual 入池 + 订阅回调触发', async () => {
    const payload = {
      eventType: 'PostToolUse',
      toolName: 'Edit',
      toolInput: { file_path: 'D:\\ai-gen\\package.json' },
      toolResponse: {},
      cwd: 'D:\\ai-gen',
      transcriptPath: null,
      raw: {},
    };
    const eventId = hookEvents.insert({
      projectId: project.id,
      source: 'claude',
      eventType: 'PostToolUse',
      sessionId: 's-ai',
      payload: JSON.stringify(payload),
    });

    const outcome = await dispatcher.onIngest({
      eventId,
      project,
      sessionId: 's-ai',
      payload: payload as never,
      source: 'claude',
    });

    // inject 命中：注入内容 = remind.md 全文
    expect(outcome.additionalContext).toContain('Keep a Changelog');
    expect(outcome.additionalContext).toContain('D:/ai-gen/package.json');
    // manual 同时入池（两条规则都命中）
    const dispatches = new HookDispatchRepository(db).list();
    expect(dispatches.some((d) => d.status === 'injected')).toBe(true);
    expect(dispatches.some((d) => d.status === 'pending')).toBe(true);

    // ⑦ 订阅回调（fire-and-forget，给微任务队列排空的时间）
    await new Promise((r) => setTimeout(r, 20));
    expect((globalThis.__changelogReminderEvents as string[])).toContain('PostToolUse');
  });

  it('不命中场景：路径不符的事件不注入', async () => {
    const payload = {
      eventType: 'PostToolUse',
      toolName: 'Edit',
      toolInput: { file_path: 'D:\\ai-gen\\src\\app.ts' },
      toolResponse: {},
      cwd: 'D:\\ai-gen',
      transcriptPath: null,
      raw: {},
    };
    const eventId = hookEvents.insert({
      projectId: project.id,
      source: 'claude',
      eventType: 'PostToolUse',
      sessionId: 's-ai',
      payload: JSON.stringify(payload),
    });
    const outcome = await dispatcher.onIngest({
      eventId,
      project,
      sessionId: 's-ai',
      payload: payload as never,
      source: 'claude',
    });
    expect(outcome.additionalContext).toBeUndefined();
  });
});

describe('热重载根的纳管边界（缺根不挂 watcher / 手动重新扫描）', () => {
  let db: DatabaseSync;
  let loader: WeavePluginLoader;
  let base: string;
  let savedAppdata: string | undefined;
  let savedXdg: string | undefined;

  beforeEach(async () => {
    base = await mkdtemp(path.join(tmpdir(), 'weave-rescan-'));
    // dataDir 重定向：rescanRoots 会重登记全局根，别去读真数据目录
    savedAppdata = process.env.APPDATA;
    savedXdg = process.env.XDG_CONFIG_HOME;
    process.env.APPDATA = base;
    process.env.XDG_CONFIG_HOME = base;
    db = openDatabase(':memory:');
    loader = new WeavePluginLoader({
      rules: new HookRuleRepository(db),
      registry: new HookRuleRegistry(new HookRuleRepository(db)),
      states: new PluginStateRepository(db),
    });
  });

  afterEach(async () => {
    loader.stopWatching();
    if (savedAppdata === undefined) delete process.env.APPDATA;
    else process.env.APPDATA = savedAppdata;
    if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = savedXdg;
    db.close();
    await rm(base, { recursive: true, force: true });
  });

  it('根在启动时不存在 → watchRoots 不纳管（挂不上），rescanRoots 后重扫进来', async () => {
    const projectPath = path.join(base, 'proj');
    const pluginsRoot = path.join(projectPath, '.weave', 'plugins');
    // 启动态：根不存在（loadRoot 登记该根，readdir 失败即「无插件」）
    expect(await loader.loadRoot(pluginsRoot, 'project', 7)).toHaveLength(0);
    loader.watchRoots();

    // 运行期才把根建起来：缺根的根挂不上 watcher（chokidar 会上溯挂祖先目录，
    // 见 watchRoots 注释），这些写入不会触发重扫——插件此刻不可见。
    await writePlugin(pluginsRoot, 'doc-update-check', BASE_MANIFEST, {
      'rules.json': JSON.stringify(BASE_RULES),
    });
    expect(loader.list()).toHaveLength(0);

    await loader.rescanRoots([{ id: 7, path: projectPath }]);
    expect(loader.list().map((p) => p.id)).toEqual(['doc-update-check']);
  });

  it('运行期新登记的项目：rescanRoots 一并登记其 .weave/plugins（不必等重启）', async () => {
    const projectPath = path.join(base, 'proj-late');
    await writePlugin(path.join(projectPath, '.weave', 'plugins'), 'doc-update-check', BASE_MANIFEST, {
      'rules.json': JSON.stringify(BASE_RULES),
    });

    await loader.rescanRoots([{ id: 9, path: projectPath }]);
    expect(loader.list().map((p) => p.id)).toEqual(['doc-update-check']);
    expect(loader.list()[0]).toMatchObject({ scope: 'project', projectId: 9 });
  });
});
