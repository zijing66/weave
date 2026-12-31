import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase } from '../db/db.js';
import { ProjectRepository } from '../repositories/projects.js';
import { createWeaveServer } from '../daemon/server.js';
import { setDaemonSettingsDb } from '../daemon/settings.js';
import { getHarnessConfigDir } from '../db/paths.js';
import type { ProjectOpener } from '../daemon/opener.js';

/**
 * 网关路由的 models/preview/selectModel 集成（claude 面）。WEAVE_DATA_DIR 隔离
 * gateways.json 与配置快照落盘（打真机数据目录会污染活档案库）。
 */
describe('POST /harness-config/gateway（models 清单与写前预览）', () => {
  let db: DatabaseSync;
  let server: Server;
  let port: number;
  let projectPath: string;
  let projectId: number;
  let dataDir: string;
  let prevDataDir: string | undefined;
  /** 家目录替身（HOME/USERPROFILE）：activate 写 user/global 档走真实 homedir()，
   * 不隔离会把测试档案写进真机 ~/.claude/settings.json。 */
  let homeDir: string;
  let prevHome: string | undefined;
  let prevUserProfile: string | undefined;
  const opener: ProjectOpener = {
    openExplorer: async () => {},
    openTerminal: async () => {},
    runInTerminal: async () => {},
  };

  const post = (body: Record<string, unknown>): Promise<Response> =>
    fetch(`http://127.0.0.1:${port}/harness-config/gateway`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ harness: 'claude', ...body }),
    });

  beforeAll(async () => {
    db = openDatabase(':memory:');
    const projects = new ProjectRepository(db);
    projectPath = await mkdtemp(path.join(tmpdir(), 'weave-gw-routes-'));
    projectId = projects.register({ path: projectPath, name: 'gw-routes', token: 't', source: 'init' }).id;
    dataDir = await mkdtemp(path.join(tmpdir(), 'weave-gw-data-'));
    prevDataDir = process.env.WEAVE_DATA_DIR;
    process.env.WEAVE_DATA_DIR = dataDir;
    homeDir = await mkdtemp(path.join(tmpdir(), 'weave-gw-home-'));
    prevHome = process.env.HOME;
    prevUserProfile = process.env.USERPROFILE;
    process.env.HOME = homeDir;
    process.env.USERPROFILE = homeDir;
    setDaemonSettingsDb(db);
    server = createWeaveServer({ projects, port: 0, opener });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as { port: number }).port;
  });

  afterAll(async () => {
    server.close();
    db.close();
    setDaemonSettingsDb(null);
    if (prevDataDir === undefined) delete process.env.WEAVE_DATA_DIR;
    else process.env.WEAVE_DATA_DIR = prevDataDir;
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevUserProfile;
    await rm(projectPath, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
    await rm(homeDir, { recursive: true, force: true });
  });

  it('save 带 models 清单 → list 回读；preview 出草稿投影文本段（不落盘）', async () => {
    const saved = await post({
      action: 'save',
      name: '主档',
      baseUrl: 'https://gw.example',
      authToken: 'tk',
      wireFormat: 'anthropic',
      models: [
        { id: 'gw-a', tier: 'default' },
        { id: 'gw-o', tier: 'opus' },
      ],
    });
    expect(saved.status).toBe(200);
    const savedBody = (await saved.json()) as { gateway: { id: string; models: Array<{ id: string; tier?: string }>; model: string | null } };
    expect(savedBody.gateway.models).toEqual([
      { id: 'gw-a', tier: 'default' },
      { id: 'gw-o', tier: 'opus' },
    ]);
    expect(savedBody.gateway.model).toBe('gw-a');

    const preview = await post({
      action: 'preview',
      baseUrl: 'https://gw.example',
      authToken: 'tk',
      wireFormat: 'anthropic',
      models: [{ id: 'gw-a', tier: 'default' }],
    });
    expect(preview.status).toBe(200);
    const pv = (await preview.json()) as { sections: Array<{ file: string; before: string; after: string }> };
    expect(pv.sections.length).toBeGreaterThan(0);
    const main = pv.sections.find((s) => s.file === 'user');
    expect(main).toBeTruthy();
    expect(main!.after).toContain('"ANTHROPIC_MODEL": "gw-a"');
    expect(main!.after).toContain('"ANTHROPIC_BASE_URL": "https://gw.example"');
    // sideEffect 段（global 档 hasCompletedOnboarding）也随预览下发
    expect(pv.sections.some((s) => s.file === 'global')).toBe(true);
  });

  it('activate 按档案整组投影落盘 + 步②数据源（setup-steps：无独立模型步，权限步为可选插步）', async () => {
    const list = await post({ action: 'list' });
    const store = (await list.json()) as { gateways: Array<{ id: string; name: string }> };
    const entry = store.gateways.find((g) => g.name === '主档')!;

    const activated = await post({ action: 'activate', id: entry.id });
    expect(activated.status).toBe(200);
    const body = (await activated.json()) as {
      values: { env: Record<string, string> };
    };
    expect(body.values.env['ANTHROPIC_MODEL']).toBe('gw-a');
    expect(body.values.env['ANTHROPIC_DEFAULT_OPUS_MODEL']).toBe('gw-o');

    // 落盘真实发生（gateways.json activeId）
    const gwStore = JSON.parse(
      await readFile(path.join(getHarnessConfigDir(dataDir), 'claude', 'gateways.json'), 'utf8'),
    );
    expect(gwStore.activeId).toBe(entry.id);

    const steps = await fetch(`http://127.0.0.1:${port}/harness-setup-steps?harness=claude`);
    const stepsBody = (await steps.json()) as {
      steps: Array<{
        id: string;
        gateway?: {
          gateways: Array<{ id: string; models: Array<{ id: string }> | null }>;
          modelSlots: Array<{ id: string; supportsName?: boolean }>;
        };
      }>;
    };
    expect(stepsBody.steps.map((s) => s.id)).toEqual(['install', 'authGateway', 'permissions', 'general']);
    const gwStep = stepsBody.steps.find((s) => s.id === 'authGateway')!;
    expect(gwStep.gateway!.modelSlots).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'default', supportsName: false }),
      expect.objectContaining({ id: 'subagent', supportsName: false }),
    ]));
    expect(gwStep.gateway!.gateways[0]!.models).toEqual([
      { id: 'gw-a', tier: 'default' },
      { id: 'gw-o', tier: 'opus' },
    ]);
  });

  it('selectModel：档案默认位重排 + active 档案重放激活（配置文件 model 跟切）', async () => {
    const list = await post({ action: 'list' });
    const store = (await list.json()) as { activeId: string | null; gateways: Array<{ id: string; name: string }> };
    const entry = store.gateways.find((g) => g.name === '主档')!;
    expect(store.activeId).toBe(entry.id);

    const sel = await post({ action: 'selectModel', id: entry.id, model: 'gw-o' });
    expect(sel.status).toBe(200);
    const body = (await sel.json()) as {
      gateway: { model: string | null; models: Array<{ id: string; tier?: string }> };
      values: { env: Record<string, string> };
    };
    expect(body.gateway.model).toBe('gw-o');
    expect(body.gateway.models.find((m) => m.id === 'gw-o')!.tier).toBe('default');
    expect(body.gateway.models.find((m) => m.id === 'gw-a')!.tier).toBeUndefined();
    // active 档案重放：配置文件 model 键跟切（claude = ANTHROPIC_MODEL）
    expect(body.values.env['ANTHROPIC_MODEL']).toBe('gw-o');
    // 整组替换：gw-o 现在是 default 槽；原 opus 槽被删
    expect(body.values.env['ANTHROPIC_DEFAULT_OPUS_MODEL']).toBeUndefined();
  });

  it('保存并激活：模型 ID/显示名/默认与子代理位的预览等于落盘', async () => {
    const models = [
      { id: 'default-v2[1m]', tier: 'default' },
      { id: 'subagent-v2', tier: 'subagent' },
      { id: 'sonnet-v2[1m]', tier: 'sonnet', name: 'Sonnet V2' },
      { id: 'haiku-v2', tier: 'haiku', name: 'Haiku V2' },
    ];
    const draft = { name: '配对回归', baseUrl: 'https://gw.example', authToken: 'tk', wireFormat: 'anthropic', models };
    const previewResponse = await post({ action: 'preview', ...draft });
    expect(previewResponse.status).toBe(200);
    const preview = await previewResponse.json() as { sections: Array<{ file: string; after: string }> };
    const expected = JSON.parse(preview.sections.find((s) => s.file === 'user')!.after);
    const savedResponse = await post({ action: 'save', ...draft });
    expect(savedResponse.status).toBe(200);
    const saved = await savedResponse.json() as { gateway: { id: string; models: unknown[] } };
    expect(saved.gateway.models).toEqual(models);
    const activatedResponse = await post({ action: 'activate', id: saved.gateway.id });
    expect(activatedResponse.status).toBe(200);
    const activated = await activatedResponse.json() as { values: { env: Record<string, string> } };
    expect(activated.values).toEqual(expected);
    expect(activated.values.env).toMatchObject({
      ANTHROPIC_MODEL: 'default-v2[1m]',
      CLAUDE_CODE_SUBAGENT_MODEL: 'subagent-v2',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'sonnet-v2[1m]',
      ANTHROPIC_DEFAULT_SONNET_MODEL_NAME: 'Sonnet V2',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: 'haiku-v2',
      ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME: 'Haiku V2',
    });

    const emptyDraft = { ...draft, models: [] };
    const emptyPreviewResponse = await post({ action: 'preview', ...emptyDraft });
    expect(emptyPreviewResponse.status).toBe(200);
    const emptyPreview = await emptyPreviewResponse.json() as { sections: Array<{ file: string; after: string }> };
    const emptyExpected = JSON.parse(emptyPreview.sections.find((s) => s.file === 'user')!.after);
    expect(emptyExpected.env.CLAUDE_CODE_SUBAGENT_MODEL).toBeUndefined();
    expect(emptyExpected.env.ANTHROPIC_MODEL).toBeUndefined();
    const clearedSave = await post({ action: 'save', ...emptyDraft });
    expect(clearedSave.status).toBe(200);
    const clearedActivate = await post({ action: 'activate', id: saved.gateway.id });
    expect(clearedActivate.status).toBe(200);
    expect((await clearedActivate.json() as { values: unknown }).values).toEqual(emptyExpected);
  });

  it('codex / agy 网关写入落位（cc-switch 同形）并能 reset 清干净', async () => {
    const savedCodexHome = process.env.CODEX_HOME;
    const savedAgyHome = process.env.AGY_HOME;
    const savedAgyShared = process.env.AGY_SHARED_HOME;
    delete process.env.CODEX_HOME;
    delete process.env.AGY_HOME;
    delete process.env.AGY_SHARED_HOME;
    try {
      const postH = (harness: string, body: Record<string, unknown>): Promise<Response> =>
        fetch(`http://127.0.0.1:${port}/harness-config/gateway`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ harness, ...body }),
        });

      const codexApply = await postH('codex', {
        action: 'apply',
        baseUrl: 'https://gw.example',
        authToken: 'codex-tok',
        model: 'ftm-flash',
        wireFormat: 'responses',
      });
      expect(codexApply.status).toBe(200);
      expect(((await codexApply.json()) as { configured: { state: string } }).configured.state).toBe('ok');
      const codexText = await readFile(path.join(homeDir, '.codex', 'config.toml'), 'utf-8');
      expect(codexText).toContain('model_provider = "custom"');
      expect(codexText).toContain('[model_providers.custom]');
      expect(codexText).toContain('experimental_bearer_token = "codex-tok"');
      expect(codexText).toContain('model = "ftm-flash"');
      const codexReset = await postH('codex', { action: 'reset' });
      expect(codexReset.status).toBe(200);
      const codexAfter = await readFile(path.join(homeDir, '.codex', 'config.toml'), 'utf-8');
      expect(codexAfter).not.toContain('model_provider =');
      expect(codexAfter).toContain('[model_providers.custom]');

      const agyApply = await postH('antigravity', {
        action: 'apply',
        baseUrl: 'https://gw.example/v1beta',
        authToken: 'agy-tok',
        models: [{ id: 'gemini-4-carbon', tier: 'default' }],
        wireFormat: 'genai',
      });
      expect(agyApply.status).toBe(200);
      const agyCfg = JSON.parse(await readFile(path.join(homeDir, '.gemini', 'config', 'config.json'), 'utf-8'));
      expect(agyCfg.gateway.enabled).toBe(true);
      expect(agyCfg.gateway.url).toBe('https://gw.example');
      expect(agyCfg.gateway.apiKey).toBe('agy-tok');
      expect(agyCfg.models).toEqual({ defaultModelId: 'gemini-4-carbon', list: [{ modelId: 'gemini-4-carbon' }] });
      const agyReset = await postH('antigravity', { action: 'reset' });
      expect(agyReset.status).toBe(200);
      const agyAfter = JSON.parse(await readFile(path.join(homeDir, '.gemini', 'config', 'config.json'), 'utf-8'));
      expect(agyAfter.gateway).toBeUndefined();
      expect(agyAfter.models).toBeUndefined();
    } finally {
      if (savedCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = savedCodexHome;
      if (savedAgyHome === undefined) delete process.env.AGY_HOME;
      else process.env.AGY_HOME = savedAgyHome;
      if (savedAgyShared === undefined) delete process.env.AGY_SHARED_HOME;
      else process.env.AGY_SHARED_HOME = savedAgyShared;
    }
  });

  it('preview 按 id 投影已存档案；不存在的 id 404', async () => {
    const list = await post({ action: 'list' });
    const store = (await list.json()) as { gateways: Array<{ id: string }> };
    const ok = await post({ action: 'preview', id: store.gateways[0]!.id });
    expect(ok.status).toBe(200);
    const pv = (await ok.json()) as { sections: unknown[] };
    expect(Array.isArray(pv.sections)).toBe(true);

    const missing = await post({ action: 'preview', id: 'nope' });
    expect(missing.status).toBe(404);
  });
});
