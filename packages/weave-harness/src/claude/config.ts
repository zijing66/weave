import fs from 'node:fs/promises';
import { homedir as osHomedir } from 'node:os';
import path from 'node:path';
import type {
  ConfigCatalog,
  ConfigFileId,
  ConfigFileSpec,
  ConfigGatewaySurface,
  ConfigKeySpec,
  ConfigPermissionsSurface,
  ConfigManagedEntry,
  ConfigSurface,
  ProvisionSurface,
} from '../driver.js';
import { CONFIG_SHAPE_OVERRIDES } from './config-shapes.js';
import { fetchGatewayModels } from '../shared/model-fetch.js';
import { WEAVE_MARKETPLACE } from './plugins.js';
import {
  CLAUDE_ENV_VARS,
  CLAUDE_SETTINGS_GROUPS,
  CLAUDE_SETTINGS_KEYS,
} from './settings-catalog.generated.js';
import {
  WEAVE_PERMISSIONS_ALLOW,
  WEAVE_PERMISSIONS_DENY,
  statusLineIsWeave,
} from './settings-gen.js';

const MAX_BYTES = 2 * 1024 * 1024;
const DEFAULT_BASE_URL = 'https://api.anthropic.com';

/**
 * 表单只读的 weave 托管键（点号路径）。`statusLine` 另按「命令是否指向 weave」判。
 * `permissions` 不在这里：weave 只往它的 allow/deny 里加几条，判据见 {@link managedEntries}。
 * `enabledPlugins` 也不整键托管：weave 只写 `name@weave`（weave 市场的插件），
 * 用户从官方市场装的（`figma@claude-plugins-official`…）是自己的，判据见 {@link managedEntries}。
 */
const MANAGED_PATHS = ['$comment', 'hooks', 'env.WEAVE_ENABLED'];

type FileCtx = { projectPath: string | null; homedir: string };

const FILES: ReadonlyArray<{ id: ConfigFileId; profiles: boolean }> = [
  { id: 'user', profiles: true },
  { id: 'project', profiles: false },
  { id: 'projectLocal', profiles: false },
  { id: 'global', profiles: true },
];

function pathOf(id: ConfigFileId, ctx: FileCtx): string {
  switch (id) {
    case 'user':
      return path.join(ctx.homedir, '.claude', 'settings.json');
    case 'project':
      return ctx.projectPath ? path.join(ctx.projectPath, '.claude', 'settings.json') : '';
    case 'projectLocal':
      return ctx.projectPath ? path.join(ctx.projectPath, '.claude', 'settings.local.json') : '';
    case 'global':
      return path.join(ctx.homedir, '.claude.json');
  }
}

/** 文档的 Scope 词表 → 文件档位（`local` 即项目本地那份）。 */
function scopeKeyOf(file: ConfigFileId): string {
  return file === 'projectLocal' ? 'local' : file;
}

/** 某档可见的键：global 档只要 global 键；其余档 = any 键 + 本档专属键。 */
function keysOf(file: ConfigFileId): readonly ConfigKeySpec[] {
  if (file === 'global') return CLAUDE_SETTINGS_KEYS.filter((k) => k.scope === 'global');
  const own = scopeKeyOf(file);
  return CLAUDE_SETTINGS_KEYS.filter((k) => k.scope === 'any' || k.scope === own);
}

/** 生成器抽不出的值形状（数组元素字段、少数 map 的值）由覆盖表补上。 */
function withShapes(keys: readonly ConfigKeySpec[]): ConfigKeySpec[] {
  return keys.map((k) => (k.key in CONFIG_SHAPE_OVERRIDES ? { ...k, ...CONFIG_SHAPE_OVERRIDES[k.key] } : k));
}

function topKeysOf(file: ConfigFileId): Set<string> {
  return new Set(keysOf(file).map((k) => k.key.split('.')[0]));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isDangerousSegment(seg: string): boolean {
  return seg === '__proto__' || seg === 'constructor' || seg === 'prototype';
}

/** 点号路径 → 值（逐段走，只在普通对象上走）。 */
function readPath(root: Record<string, unknown>, dotted: string): unknown {
  let cur: unknown = root;
  for (const seg of dotted.split('.')) {
    if (!isPlainObject(cur)) return undefined;
    cur = cur[seg];
  }
  return cur;
}

/** 点号路径 → 写入（空段/危险段一律拒绝，避免 __proto__ 注入）。 */
function assignPath(root: Record<string, unknown>, dotted: string, value: unknown): void {
  const segs = dotted.split('.');
  if (segs.some((s) => !s || isDangerousSegment(s))) throw new Error(`非法配置键：${dotted}`);
  let cur = root;
  for (const seg of segs.slice(0, -1)) {
    if (!isPlainObject(cur[seg])) cur[seg] = {};
    cur = cur[seg] as Record<string, unknown>;
  }
  cur[segs[segs.length - 1]] = value;
}

async function readRawObject(file: string): Promise<Record<string, unknown>> {
  let text: string;
  try {
    const stat = await fs.stat(file);
    if (stat.size > MAX_BYTES) throw new Error(`配置文件超过 ${MAX_BYTES} 字节：${file}`);
    text = await fs.readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw err;
  }
  const body = text.replace(/^\uFEFF/, '').trim();
  if (!body) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new Error(`配置文件不是合法 JSON：${file}`);
  }
  if (!isPlainObject(parsed)) throw new Error(`配置文件顶层不是对象：${file}`);
  return parsed;
}

async function writeRawObject(file: string, values: Record<string, unknown>): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(values, null, 2)}\n`, 'utf8');
  await fs.rename(tmp, file);
}

function resolveFile(file: ConfigFileId, ctx: FileCtx): string {
  const p = pathOf(file, ctx);
  if (!p) throw new Error(`配置档位 ${file} 需要项目路径`);
  return p;
}

function credentialOf(
  values: Record<string, unknown>,
  inherited: Record<string, unknown> | null,
  input: { apiKey?: string | null; authToken?: string | null },
): { token: string; authScheme: 'api-key' | 'bearer' } | null {
  const envOf = (src: Record<string, unknown> | null): Record<string, unknown> =>
    src && isPlainObject(src['env']) ? (src['env'] as Record<string, unknown>) : {};
  const str = (env: Record<string, unknown>, name: string): string =>
    typeof env[name] === 'string' ? (env[name] as string) : '';
  // 凭据整组取、不逐键混配：当前档自己有凭据就用当前档的（凭据跟 baseUrl 配套，
  // 跨档混搭会把 user 档的 key 发去项目档的网关）；整档都没有才继承 user 档。
  const own = envOf(values);
  const inh = envOf(inherited);
  if (input.authToken) return { token: input.authToken, authScheme: 'bearer' };
  if (input.apiKey) return { token: input.apiKey, authScheme: 'api-key' };
  const ownKey = str(own, 'ANTHROPIC_API_KEY');
  if (ownKey) return { token: ownKey, authScheme: 'api-key' };
  const ownToken = str(own, 'ANTHROPIC_AUTH_TOKEN');
  if (ownToken) return { token: ownToken, authScheme: 'bearer' };
  const inhKey = str(inh, 'ANTHROPIC_API_KEY');
  if (inhKey) return { token: inhKey, authScheme: 'api-key' };
  const inhToken = str(inh, 'ANTHROPIC_AUTH_TOKEN');
  if (inhToken) return { token: inhToken, authScheme: 'bearer' };
  return null;
}

/**
 * 预写文件夹信任（init 时替用户答掉 claude 首开的「是否信任该文件夹」）：
 * `~/.claude.json` 顶层 `projects` 里该目录的 `hasTrustDialogAccepted: true`。
 *
 * 键形是 claude 自己的归一（本机 2.1.296 实测）：正斜杠绝对路径、保留原大小写。
 * 就着原对象改、只动这一个布尔，其余键（含其他项目条目）原位保留；已信任即
 * no-op 不重写。原子写（tmp+rename）；文件损坏/超限抛错，由调用方捕获。
 */
export async function ensureTrustAccepted(projectPath: string): Promise<void> {
  const file = pathOf('global', { projectPath: null, homedir: osHomedir() });
  const raw = await readRawObject(file);
  const key = path.resolve(projectPath).replace(/\\/g, '/');
  const projects = isPlainObject(raw['projects']) ? raw['projects'] : {};
  const entry = isPlainObject(projects[key]) ? projects[key] : {};
  if (entry['hasTrustDialogAccepted'] === true) return;
  projects[key] = { ...entry, hasTrustDialogAccepted: true };
  raw['projects'] = projects;
  await writeRawObject(file, raw);
}

export const CLAUDE_PROVISION: ProvisionSurface = {
  harness: 'claude',
  prewriteTrust: ensureTrustAccepted,
};

/** 网关子面：env 三键（ANTHROPIC_BASE_URL/AUTH_TOKEN/MODEL），user 档。线格式只有
 * anthropic 一种（url 收 `/v1` 尾的口径归 models()），词表单值不渲染选择器。 */
const GATEWAY: ConfigGatewaySurface = {
  file: 'user',
  // env 键官方词表 scope any——项目档 .claude/settings.json 的 env 网关四键覆盖
  // 全局（设置层级 user < project），项目级独立激活走这里。
  projectFile: 'project',
  wireFormats: [{ id: 'anthropic', label: 'Anthropic (/v1/messages)', apiFormat: 'anthropic-messages' }],
  defaultWireFormat: 'anthropic',
  // 默认模型、子代理模型与四个别名档分别配置；子代理空值回落宿主默认。
  modelSlots: [
    { id: 'default', label: 'Default (ANTHROPIC_MODEL)', supportsName: false },
    { id: 'subagent', label: 'Subagent (CLAUDE_CODE_SUBAGENT_MODEL)', optional: true, supportsName: false },
    { id: 'opus', label: 'Opus (ANTHROPIC_DEFAULT_OPUS_MODEL)' },
    { id: 'sonnet', label: 'Sonnet (ANTHROPIC_DEFAULT_SONNET_MODEL)' },
    { id: 'haiku', label: 'Haiku (ANTHROPIC_DEFAULT_HAIKU_MODEL)' },
    { id: 'fable', label: 'Fable (ANTHROPIC_DEFAULT_FABLE_MODEL)', optional: true },
  ],
  sideFiles: ['global'],

  configured(values) {
    const env = isPlainObject(values['env']) ? (values['env'] as Record<string, unknown>) : {};
    const url = typeof env['ANTHROPIC_BASE_URL'] === 'string' && env['ANTHROPIC_BASE_URL'] ? env['ANTHROPIC_BASE_URL'] : null;
    const key =
      (typeof env['ANTHROPIC_API_KEY'] === 'string' && env['ANTHROPIC_API_KEY']) ||
      (typeof env['ANTHROPIC_AUTH_TOKEN'] === 'string' && env['ANTHROPIC_AUTH_TOKEN']) ||
      null;
    if (url && key) return { state: 'ok' };
    return { state: 'pending', detail: url ? 'missing credentials' : key ? 'missing url' : undefined };
  },

  apply({ view, baseUrl, authToken, model, models }) {
    const env: Record<string, unknown> = {
      ...(isPlainObject(view['env']) ? (view['env'] as Record<string, unknown>) : {}),
    };
    if (baseUrl) env.ANTHROPIC_BASE_URL = baseUrl;
    if (authToken) env.ANTHROPIC_AUTH_TOKEN = authToken;
    if (model) env.ANTHROPIC_MODEL = model;
    if (models) {
      // 清单整组投影（槽位 → env 键；键名拼装表唯一出处 = 本处）。
      // 整组替换语义：未填槽 = 删键（残留的旧档位键会指向别家网关的模型）。
      // 展示名随档落 `*_MODEL_NAME`（/model picker 行名，官方词表只有四别名档有
      // 此变体；name 缺省或与 id 同名 = 宿主本就显示 id，不写键）。
      const slots = this.modelSlots ?? [];
      const byTier = new Map(models.filter((m) => m.tier && m.id).map((m) => [m.tier, m]));
      const plain = models.find((m) => !m.tier && m.id);
      if (plain && !byTier.has('default')) byTier.set('default', plain);
      for (const slot of slots) {
        const hit = byTier.get(slot.id);
        if (slot.id === 'default' || slot.id === 'subagent') {
          const key = slot.id === 'default' ? 'ANTHROPIC_MODEL' : 'CLAUDE_CODE_SUBAGENT_MODEL';
          if (hit) env[key] = hit.id;
          else delete env[key];
          continue;
        }
        const upper = slot.id.toUpperCase();
        const key = `ANTHROPIC_DEFAULT_${upper}_MODEL`;
        if (hit) env[key] = hit.id;
        else delete env[key];
        const nameKey = `ANTHROPIC_DEFAULT_${upper}_MODEL_NAME`;
        if (hit && hit.name && hit.name !== hit.id) env[nameKey] = hit.name;
        else delete env[nameKey];
      }
    }
    return {
      values: { ...view, env },
      // 走自定义网关须跳过 claude 首开 onboarding（`~/.claude.json` 顶层，global
      // 档浅合并写），否则首启仍卡引导页（2026-12-07 用户裁决：第 2 步落盘时到位）。
      sideEffects: [{ file: 'global', values: { hasCompletedOnboarding: true } }],
    };
  },

  current(values) {
    const env = isPlainObject(values['env']) ? (values['env'] as Record<string, unknown>) : {};
    const baseUrl = typeof env['ANTHROPIC_BASE_URL'] === 'string' ? env['ANTHROPIC_BASE_URL'] : '';
    const authToken =
      (typeof env['ANTHROPIC_AUTH_TOKEN'] === 'string' && env['ANTHROPIC_AUTH_TOKEN']) ||
      (typeof env['ANTHROPIC_API_KEY'] === 'string' && env['ANTHROPIC_API_KEY']) ||
      '';
    return baseUrl ? { baseUrl, authToken } : null;
  },

  /** 切回官方：删 env 网关键 + 五档别名键（OAuth 凭据照常生效）。 */
  reset(view) {
    const env = isPlainObject(view['env']) ? { ...(view['env'] as Record<string, unknown>) } : {};
    delete env['ANTHROPIC_BASE_URL'];
    delete env['ANTHROPIC_AUTH_TOKEN'];
    delete env['ANTHROPIC_API_KEY'];
    delete env['ANTHROPIC_MODEL'];
    delete env['CLAUDE_CODE_SUBAGENT_MODEL'];
    for (const slot of this.modelSlots ?? []) {
      if (slot.id !== 'default' && slot.id !== 'subagent') {
        const upper = slot.id.toUpperCase();
        delete env[`ANTHROPIC_DEFAULT_${upper}_MODEL`];
        delete env[`ANTHROPIC_DEFAULT_${upper}_MODEL_NAME`];
      }
    }
    const values = { ...view };
    if (Object.keys(env).length > 0) values['env'] = env;
    else delete values['env'];
    return { values };
  },
};

/** 权限子面：`permissions.defaultMode`（bypassPermissions 档附带
 * `skipDangerousModePermissionPrompt: true` 免确认弹窗），user 档。档位词表
 * 对齐 settings-catalog.generated 的 options（auto/manual 是 CLI 会话级档，
 * 不进持久化默认档词表）。 */
const PERMISSIONS: ConfigPermissionsSurface = {
  file: 'user',
  // permissions.defaultMode 官方词表 scope any——项目档 .claude/settings.json 覆盖全局。
  projectFile: 'project',
  recommended: 'bypassPermissions',
  modes: [
    { id: 'default', label: 'Default', description: 'Built-in default: prompt for each tool use.' },
    { id: 'acceptEdits', label: 'Accept edits', description: 'Auto-accept file edits, prompt for the rest.' },
    { id: 'plan', label: 'Plan mode', description: 'Read-only until the plan is approved.' },
    { id: 'dontAsk', label: "Don't ask", description: 'Allow rules auto-approve; the rest prompts.' },
    {
      id: 'bypassPermissions',
      label: 'Bypass permissions (full access)',
      description: 'Skip all permission prompts (recommended).',
    },
  ],

  current(values) {
    const perms = isPlainObject(values['permissions']) ? (values['permissions'] as Record<string, unknown>) : {};
    const mode = perms['defaultMode'];
    return typeof mode === 'string' && this.modes.some((m) => m.id === mode) ? mode : null;
  },

  apply(values, mode) {
    if (!this.modes.some((m) => m.id === mode)) throw new Error(`未知权限档：${mode}`);
    const perms: Record<string, unknown> = {
      ...(isPlainObject(values['permissions']) ? (values['permissions'] as Record<string, unknown>) : {}),
      defaultMode: mode,
    };
    const next: Record<string, unknown> = { ...values, permissions: perms };
    if (mode === 'bypassPermissions') next['skipDangerousModePermissionPrompt'] = true;
    return next;
  },

  reset(values) {
    const perms = isPlainObject(values['permissions']) ? { ...(values['permissions'] as Record<string, unknown>) } : {};
    delete perms['defaultMode'];
    const next: Record<string, unknown> = { ...values };
    if (Object.keys(perms).length > 0) next['permissions'] = perms;
    else delete next['permissions'];
    delete next['skipDangerousModePermissionPrompt'];
    return next;
  },
};

export const CLAUDE_CONFIG: ConfigSurface = {
  harness: 'claude',

  files(): ConfigFileSpec[] {
    return FILES.map((f) => ({ id: f.id, profiles: f.profiles, path: (c) => pathOf(f.id, c) }));
  },

  catalog(file): ConfigCatalog {
    const keys = withShapes(keysOf(file));
    return {
      groups: CLAUDE_SETTINGS_GROUPS.filter((g) => keys.some((k) => k.group === g)),
      keys,
      envVars: file === 'global' ? [] : CLAUDE_ENV_VARS,
    };
  },

  async read(file, ctx) {
    const raw = await readRawObject(resolveFile(file, ctx));
    // global 档（.claude.json）是宿主状态文件：全量透出，词表只是其中一小部分
    if (file === 'global') return raw;
    const tops = topKeysOf(file);
    const out: Record<string, unknown> = {};
    for (const k of tops) if (k in raw) assignPath(out, k, raw[k]);
    return out;
  },

  async write(file, ctx, values) {
    const target = resolveFile(file, ctx);
    const current = await readRawObject(target);
    // global 档（.claude.json）是宿主状态文件：按原样整份落（caller 只动词表键），
    // 词表外的键（projects 等）不丢；不在这里做删除合并——删除走 values 显式给
    if (file === 'global') {
      const next: Record<string, unknown> = { ...current, ...values };
      await writeRawObject(target, next);
      return;
    }
    const tops = topKeysOf(file);
    // 就着原对象改：未知键与「没动过的键」保持原位，只在末尾追加新键（少制造 diff 噪声）
    const next: Record<string, unknown> = { ...current };
    for (const key of Object.keys(current)) {
      if (tops.has(key) && !(key in values)) delete next[key];
    }
    for (const [k, v] of Object.entries(values)) {
      if (!tops.has(k.split('.')[0])) continue;
      assignPath(next, k, v);
    }
    await writeRawObject(target, next);
  },

  managedKeys(values) {
    const out = MANAGED_PATHS.filter((p) => readPath(values, p) !== undefined);
    if (values['statusLine'] !== undefined && statusLineIsWeave(values['statusLine'])) out.push('statusLine');
    return out;
  },

  managedEntries(values) {
    const out: ConfigManagedEntry[] = [];
    for (const [path, entries] of [
      ['permissions.allow', WEAVE_PERMISSIONS_ALLOW],
      ['permissions.deny', WEAVE_PERMISSIONS_DENY],
    ] as const) {
      const list = readPath(values, path);
      if (!Array.isArray(list)) continue;
      for (const entry of entries) if (list.includes(entry)) out.push({ path, entry });
    }
    // weave 市场的插件（`name@weave`）是装/停面板写进去的；其他市场的键是用户自己的
    const ep = readPath(values, 'enabledPlugins');
    if (isPlainObject(ep)) {
      for (const key of Object.keys(ep)) {
        if (key.endsWith(`@${WEAVE_MARKETPLACE}`)) out.push({ path: 'enabledPlugins', entry: key });
      }
    }
    return out;
  },

  async models(input) {
    const env = isPlainObject(input.values['env']) ? input.values['env'] : {};
    const configured = typeof env['ANTHROPIC_BASE_URL'] === 'string' ? env['ANTHROPIC_BASE_URL'] : '';
    // 项目档没配地址/凭据时继承 user 档的 env（网关部署的常态是只在 user 档配一次）
    const inherited =
      input.file && input.file !== 'user' ? await readRawObject(pathOf('user', { projectPath: null, homedir: input.homedir ?? osHomedir() })) : null;
    const inheritedUrl =
      inherited && isPlainObject(inherited['env']) && typeof (inherited['env'] as Record<string, unknown>)['ANTHROPIC_BASE_URL'] === 'string'
        ? ((inherited['env'] as Record<string, unknown>)['ANTHROPIC_BASE_URL'] as string)
        : '';
    // baseUrl 有人会把 `/v1` 一起填进来，按 SDK 的根口径收齐后再拼 `/v1/models`
    const baseUrl = (input.baseUrl || configured || inheritedUrl || DEFAULT_BASE_URL).replace(/\/+$/, '').replace(/\/v1$/, '');
    const cred = credentialOf(input.values, inherited, input);
    const testOnly = input.mode === 'test';
    const models = await fetchGatewayModels({
      baseUrl,
      apiKey: cred?.token ?? '',
      apiFormat: 'anthropic-messages',
      authScheme: cred?.authScheme ?? 'bearer',
      modelsUrl: input.modelsUrl,
      limit: testOnly ? 1 : 1000,
      timeoutMs: input.timeoutMs ?? 10_000,
    });
    // 走到这里 = 网关应答了 = 连通与凭据都验过（失败在上方抛出）
    return { models: testOnly ? [] : models, baseUrl, credential: 'ok' };
  },

  officialModels: {
    async list(input) {
      const home = input.homedir ?? osHomedir();
      let oauthToken = process.env['CLAUDE_CODE_OAUTH_TOKEN']?.trim() ?? '';
      if (!oauthToken) {
        try {
          const raw = JSON.parse(await fs.readFile(path.join(home, '.claude', '.credentials.json'), 'utf-8')) as Record<string, unknown>;
          const oauth = isPlainObject(raw['claudeAiOauth']) ? raw['claudeAiOauth'] : null;
          if (oauth && typeof oauth['accessToken'] === 'string') oauthToken = oauth['accessToken'].trim();
        } catch {
          oauthToken = '';
        }
      }
      const attempts: Array<{ token: string; authScheme: 'api-key' | 'bearer'; headers?: Record<string, string> }> = [];
      if (oauthToken) {
        attempts.push({ token: oauthToken, authScheme: 'bearer', headers: { 'anthropic-beta': 'oauth-2025-04-20' } });
      }
      const apiKey = process.env['ANTHROPIC_API_KEY']?.trim();
      if (apiKey) attempts.push({ token: apiKey, authScheme: 'api-key' });
      const authToken = process.env['ANTHROPIC_AUTH_TOKEN']?.trim();
      if (authToken) attempts.push({ token: authToken, authScheme: 'bearer' });
      if (attempts.length === 0) {
        throw new Error('未找到 Claude 官方登录凭据（~/.claude/.credentials.json 或 CLAUDE_CODE_OAUTH_TOKEN）');
      }
      let lastErr: Error | null = null;
      for (const attempt of attempts) {
        try {
          return await fetchGatewayModels({
            baseUrl: DEFAULT_BASE_URL,
            apiKey: attempt.token,
            apiFormat: 'anthropic-messages',
            authScheme: attempt.authScheme,
            limit: 1000,
            timeoutMs: input.timeoutMs ?? 10_000,
            requestHeaders: attempt.headers,
          });
        } catch (e) {
          lastErr = e instanceof Error ? e : new Error(String(e));
        }
      }
      throw lastErr ?? new Error('Claude 官方模型拉取失败');
    },
  },

  rawFormat: 'json',

  gateway: GATEWAY,

  permissions: PERMISSIONS,

  modelSetting: { file: 'user', key: 'model', projectFile: 'project' },

  parseRaw(text) {
    const parsed = JSON.parse(text) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('顶层必须是对象');
    }
    return parsed as Record<string, unknown>;
  },

  serializeRaw(values) {
    return `${JSON.stringify(values, null, 2)}\n`;
  },
};
