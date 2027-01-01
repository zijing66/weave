import fs from 'node:fs/promises';
import { homedir as osHomedir } from 'node:os';
import path from 'node:path';
import { parse } from 'smol-toml';
import type {
  ConfigCatalog,
  ConfigFileId,
  ConfigFileSpec,
  ConfigGatewaySurface,
  ConfigKeySpec,
  ConfigPermissionsSurface,
  ConfigModelOption,
  ConfigSurface,
} from '../driver.js';
import { CODEX_CONFIG_GROUPS, CODEX_CONFIG_KEYS } from './config-catalog.generated.js';
import { fetchGatewayModels } from '../shared/model-fetch.js';
import { codexConfigDir, codexHome } from './home.js';
import { CodexTomlCorruptError, removeTomlSection, removeTomlValueInText, setTomlValueInText } from './toml.js';

type FileCtx = { projectPath: string | null; homedir: string };

const FILES: ReadonlyArray<{ id: ConfigFileId; profiles: boolean }> = [
  { id: 'user', profiles: true },
  { id: 'project', profiles: false },
];

function pathOf(id: ConfigFileId, ctx: FileCtx): string {
  switch (id) {
    case 'user':
      return path.join(codexConfigDir(ctx.homedir), 'config.toml');
    case 'project':
      return path.join(ctx.projectPath ?? '', '.codex', 'config.toml');
    default:
      return '';
  }
}

/** 某档可见的键：project 档剥掉 DENYLIST（写了也被 codex 无视），user 档全量。 */
function keysOf(file: ConfigFileId): readonly ConfigKeySpec[] {
  if (file === 'project') return CODEX_CONFIG_KEYS.filter((k) => k.scope !== 'user');
  return CODEX_CONFIG_KEYS;
}

function topKeysOf(file: ConfigFileId): Set<string> {
  return new Set(keysOf(file).map((k) => k.key.split('.')[0]));
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** codex 自定义 provider 的条目 id——与 cc-switch 同一个 `custom` 表（两工具来回切不互留孤儿表）。 */
export const CODEX_GATEWAY_PROVIDER_ID = 'custom';
/** 旧版 weave 写的 provider id；读写时迁移/清理。 */
const LEGACY_GATEWAY_PROVIDER_ID = 'weave-gateway';

/** cc-switch 的 codex 关键顶层键：切路时先清，再写目标 provider 的值。 */
const CODEX_FLOOR_TOP = [
  'model_provider',
  'openai_base_url',
  'model',
  'review_model',
  'model_reasoning_effort',
  'plan_mode_reasoning_effort',
  'disable_response_storage',
  'model_catalog_json',
  'experimental_bearer_token',
  'base_url',
  'wire_api',
] as const;
const CODEX_FLOOR_NESTED: ReadonlyArray<readonly [string, string]> = [
  ['agents', 'default_subagent_model'],
  ['agents', 'default_subagent_reasoning_effort'],
  ['memories', 'extract_model'],
  ['memories', 'consolidation_model'],
];

/**
 * weave 写进 config.toml 的键（按当前值判）。codex 的写入有两扇门——weave 的
 * MCP 安装（`[mcp_servers.weave]`）与插件启停（`[plugins."<key>"] enabled`）——
 * 用户在 codex 里手编同一张表是合法操作，两边写同一个值谁后写谁生效，所以
 * v1 不上锁：只把「weave 装的那个 MCP server」标出来提示，不阻止编辑。
 */
function managedKeysOf(values: Record<string, unknown>): readonly string[] {
  const out: string[] = [];
  const servers = values['mcp_servers'];
  if (isPlainObject(servers) && 'weave' in servers) out.push('mcp_servers.weave');
  return out;
}

/**
 * `model_catalog_json` 的路径解析对齐 codex-rs（AbsolutePathBufGuard）：
 * 相对路径按 CODEX_HOME 解析、`~` 前缀展开到用户主目录，绝对路径原样。
 */
export function resolveCodexCatalogPath(raw: string, home: string): string {
  let p = raw.trim();
  if (p === '~') return home;
  if (p.startsWith('~/') || p.startsWith('~\\')) p = path.join(home, p.slice(2));
  if (path.isAbsolute(p)) return p;
  return path.join(codexHome(home), p);
}

/**
 * 模型列表：codex 没有可匿名调的 HTTP 模型接口——`model_catalog_json` 指向的
 * 本地 JSON（`{models:[{slug,display_name,…}]}`，codex-rs ModelsResponse）是
 * 自定义 provider 场景下唯一可靠的词表源；没配就诚实回空（宿主自己有内置
 * 目录，weave 不猜）。
 */
export async function modelsOf(input: {
  values: Record<string, unknown>;
  homedir?: string;
  baseUrl?: string | null;
  apiKey?: string | null;
  authToken?: string | null;
  modelsUrl?: string | null;
  wireFormat?: string | null;
  timeoutMs?: number;
  mode?: 'test' | 'list';
}): Promise<{ models: ConfigModelOption[]; baseUrl: string; credential: 'ok' | 'set' | 'none' }> {
  const providers = isPlainObject(input.values['model_providers'])
    ? (input.values['model_providers'] as Record<string, unknown>)
    : {};
  const activeId = typeof input.values['model_provider'] === 'string' ? input.values['model_provider'] : '';
  const active =
    activeId && activeId !== 'openai' && isPlainObject(providers[activeId])
      ? (providers[activeId] as Record<string, unknown>)
      : null;
  const providerUrl = active && typeof active['base_url'] === 'string' ? active['base_url'] : '';
  const providerToken =
    active && typeof active['experimental_bearer_token'] === 'string' ? active['experimental_bearer_token'] : '';
  const baseUrl = (input.baseUrl || providerUrl).trim().replace(/\/+$/, '');
  const token = (input.authToken || input.apiKey || providerToken).trim();
  const testOnly = input.mode === 'test';

  if (baseUrl && token) {
    try {
      const models = await fetchGatewayModels({
        baseUrl,
        apiKey: token,
        apiFormat: 'openai',
        modelsUrl: input.modelsUrl,
        timeoutMs: input.timeoutMs ?? 8000,
      });
      return { models: testOnly ? [] : models, baseUrl, credential: 'ok' };
    } catch (err) {
      const catalogPath = input.values['model_catalog_json'];
      if (typeof catalogPath !== 'string' || !catalogPath.trim()) throw err;
    }
  }

  const catalogPath = input.values['model_catalog_json'];
  if (typeof catalogPath !== 'string' || !catalogPath.trim()) {
    return { models: [], baseUrl, credential: token ? 'set' : 'none' };
  }
  const target = resolveCodexCatalogPath(catalogPath, input.homedir ?? osHomedir());
  let raw: string;
  try {
    raw = await fs.readFile(target, 'utf-8');
  } catch {
    throw new Error(`model_catalog_json 指向的文件读不到：${target}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`model_catalog_json 不是合法 JSON：${target}`);
  }
  const modelsList = isPlainObject(parsed) ? parsed['models'] : null;
  if (!Array.isArray(modelsList)) throw new Error('model catalog 缺 models 数组');
  const models: ConfigModelOption[] = [];
  for (const item of modelsList) {
    if (!isPlainObject(item) || typeof item['slug'] !== 'string') continue;
    models.push({
      id: item['slug'],
      ...(typeof item['display_name'] === 'string' ? { name: item['display_name'] } : {}),
      ...(typeof item['description'] === 'string' ? { createdAt: item['description'] } : {}),
    });
  }
  return { models: testOnly ? [] : models, baseUrl, credential: token ? 'set' : 'none' };
}

const CODEX_OAUTH_MODELS_URL = 'https://chatgpt.com/backend-api/codex/models';
const CODEX_OAUTH_CLIENT_VERSION = '0.169.0';

function parseCodexOfficialModels(body: unknown): ConfigModelOption[] {
  if (!isPlainObject(body) && !Array.isArray(body)) return [];
  const root = body as Record<string, unknown>;
  const entries = Array.isArray(body)
    ? body
    : Array.isArray(root['data'])
      ? root['data']
      : Array.isArray(root['models'])
        ? root['models']
        : Array.isArray(root['items'])
          ? root['items']
          : [];
  const out: ConfigModelOption[] = [];
  const push = (entry: unknown, fallbackId?: string): void => {
    if (typeof entry === 'string') {
      if (entry.trim()) out.push({ id: entry.trim() });
      return;
    }
    if (!isPlainObject(entry)) {
      if (fallbackId?.trim()) out.push({ id: fallbackId.trim() });
      return;
    }
    const id = ['slug', 'id', 'model', 'name']
      .map((k) => entry[k])
      .find((v): v is string => typeof v === 'string' && v.trim() !== '')
      ?.trim() ?? fallbackId?.trim();
    if (!id) return;
    const name = typeof entry['display_name'] === 'string' ? entry['display_name'] : undefined;
    out.push({ id, ...(name && name !== id ? { name } : {}) });
  };
  for (const entry of entries) push(entry);
  if (isPlainObject(root['models'])) {
    for (const [key, entry] of Object.entries(root['models'])) push(entry, key);
  }
  const seen = new Set<string>();
  return out
    .filter((m) => (seen.has(m.id) ? false : (seen.add(m.id), true)))
    .sort((a, b) => a.id.localeCompare(b.id));
}

async function localCodexCachedModels(home: string): Promise<ConfigModelOption[]> {
  try {
    const parsed = JSON.parse(await fs.readFile(path.join(home, 'models_cache.json'), 'utf-8')) as unknown;
    const list = isPlainObject(parsed) && Array.isArray(parsed['models']) ? parsed['models'] : null;
    if (!list) return [];
    const out: ConfigModelOption[] = [];
    for (const item of list) {
      if (!isPlainObject(item) || typeof item['slug'] !== 'string' || !item['slug']) continue;
      if (item['visibility'] === 'hide') continue;
      const name = typeof item['display_name'] === 'string' ? item['display_name'] : undefined;
      out.push({ id: item['slug'], ...(name && name !== item['slug'] ? { name } : {}) });
    }
    return out;
  } catch {
    return [];
  }
}

async function codexOfficialModels(input: { homedir?: string; timeoutMs?: number }): Promise<ConfigModelOption[]> {
  const home = codexConfigDir(input.homedir);
  let auth: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(await fs.readFile(path.join(home, 'auth.json'), 'utf-8')) as unknown;
    if (isPlainObject(parsed)) auth = parsed;
  } catch {
    auth = {};
  }
  const fallback = async (err: Error): Promise<ConfigModelOption[]> => {
    const local = await localCodexCachedModels(home);
    if (local.length > 0) return local;
    throw err;
  };
  const tokens = isPlainObject(auth['tokens']) ? auth['tokens'] : {};
  const accessToken =
    typeof tokens['access_token'] === 'string'
      ? tokens['access_token']
      : typeof tokens['accessToken'] === 'string'
        ? tokens['accessToken']
        : '';
  const accountId =
    typeof tokens['account_id'] === 'string'
      ? tokens['account_id']
      : typeof tokens['accountId'] === 'string'
        ? tokens['accountId']
        : '';
  const timeoutMs = input.timeoutMs ?? 15_000;
  if (accessToken && accountId) {
    try {
      const url = `${CODEX_OAUTH_MODELS_URL}?client_version=${CODEX_OAUTH_CLIENT_VERSION}`;
      let res: Response;
      try {
        res = await fetch(url, {
          headers: {
            authorization: `Bearer ${accessToken}`,
            'chatgpt-account-id': accountId,
            originator: 'codex_cli_rs',
            version: CODEX_OAUTH_CLIENT_VERSION,
            accept: 'application/json',
          },
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (e) {
        throw new Error(`Request failed: ${e instanceof Error ? e.message : String(e)}`);
      }
      if (!res.ok) {
        const text = (await res.text().catch(() => '')).slice(0, 512);
        throw new Error(`HTTP ${res.status}${text ? `: ${text}` : ''}`);
      }
      let body: unknown;
      try {
        body = await res.json();
      } catch {
        throw new Error('Failed to parse response');
      }
      const models = parseCodexOfficialModels(body);
      if (models.length === 0) throw new Error('官方模型列表为空');
      return models;
    } catch (err) {
      return fallback(err instanceof Error ? err : new Error(String(err)));
    }
  }
  const apiKey =
    (typeof auth['OPENAI_API_KEY'] === 'string' ? auth['OPENAI_API_KEY'] : '') || process.env['OPENAI_API_KEY'] || '';
  if (apiKey) {
    try {
      const models = await fetchGatewayModels({
        baseUrl: 'https://api.openai.com',
        apiKey,
        apiFormat: 'openai',
        limit: undefined,
        timeoutMs,
      });
      if (models.length > 0) return models;
      throw new Error('官方模型列表为空');
    } catch (err) {
      return fallback(err instanceof Error ? err : new Error(String(err)));
    }
  }
  return fallback(new Error('未找到 Codex 官方登录凭据（~/.codex/auth.json）'));
}

/**
 * 预写文件夹信任（init 时替用户答掉 codex 首开的「是否信任该文件夹」）：
 * `~/.codex/config.toml` 的 `[projects.'<dir>'] trust_level = "trusted"`。
 *
 * 键形是 codex 自己的归一（本机 0.164 实测）：win32 = 全小写 + 反斜杠、
 * literal string；posix = 原样。已有 `projects` 节时先按「忽略大小写与分隔符
 * 等值」找既有键沿用其键形——codex 打开过的项目它自己已经写过一份，weave
 * 再造一份异形键宿主不认。行级编辑保用户注释；损坏抛 `CodexTomlCorruptError`。
 */
export async function ensureTrustAccepted(projectPath: string): Promise<void> {
  const target = path.join(codexHome(), 'config.toml');
  let text = '';
  try {
    text = await fs.readFile(target, 'utf-8');
  } catch {
    /* 新文件 */
  }
  let parsed: Record<string, unknown>;
  try {
    parsed = parse(text) as Record<string, unknown>;
  } catch (e) {
    throw new CodexTomlCorruptError(
      `${target} is not valid TOML — refusing to write: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  const resolved = path.resolve(projectPath);
  const projects = isPlainObject(parsed['projects']) ? parsed['projects'] : {};
  const eq = (a: string, b: string) =>
    process.platform === 'win32'
      ? a.toLowerCase().replaceAll('/', '\\') === b.toLowerCase().replaceAll('/', '\\')
      : a === b;
  const existing = Object.keys(projects).find((k) => eq(k, resolved));
  const dirKey = existing ?? codexProjectKey(resolved);
  const next = setTomlValueInText(text, ['projects', dirKey, 'trust_level'], 'trusted');
  if (next === text) return;
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, next, 'utf-8');
}

/** codex 归一的 projects 键（win32 = 小写反斜杠；posix = 原样）。 */
function codexProjectKey(dir: string): string {
  return process.platform === 'win32' ? dir.toLowerCase() : dir;
}

/** 网关子面：`model_providers.custom` 条目 + `model_provider = "custom"` 指针，
 * user 档（config.toml）。落点与键形对齐 cc-switch：官方直连删 `model_provider`
 * 并清顶层 provider 所有键；第三方路由表固定 `custom`、Key 放条目内
 * `experimental_bearer_token`（auth.json 只归官方登录）。线格式只剩 responses。 */
const GATEWAY: ConfigGatewaySurface = {
  file: 'user',
  wireFormats: [{ id: 'responses', label: 'Responses API', apiFormat: 'openai' }],
  defaultWireFormat: 'responses',
  // codex 无多模型键组（model_catalog_json 是读侧文件）——清单只作候选，激活写一个 model 键。
  singleModelField: true,

  configured(values) {
    const providers = isPlainObject(values['model_providers']) ? (values['model_providers'] as Record<string, unknown>) : {};
    const id = typeof values['model_provider'] === 'string' ? values['model_provider'] : '';
    const active = id && id !== 'openai' && isPlainObject(providers[id]) ? (providers[id] as Record<string, unknown>) : null;
    if (active && typeof active['base_url'] === 'string' && active['base_url']) {
      return { state: 'ok', detail: id };
    }
    const customEntry = isPlainObject(providers[CODEX_GATEWAY_PROVIDER_ID])
      ? (providers[CODEX_GATEWAY_PROVIDER_ID] as Record<string, unknown>)
      : null;
    const url = customEntry && typeof customEntry['base_url'] === 'string' && customEntry['base_url'] ? customEntry['base_url'] : null;
    return { state: 'pending', detail: url ? 'model_provider not pointed' : undefined };
  },

  apply({ view, baseUrl, authToken, model, models }) {
    if (!baseUrl) return { values: view };
    const providers = {
      ...(isPlainObject(view['model_providers']) ? (view['model_providers'] as Record<string, unknown>) : {}),
    };
    delete providers[LEGACY_GATEWAY_PROVIDER_ID];
    providers[CODEX_GATEWAY_PROVIDER_ID] = {
      name: 'weave gateway',
      base_url: baseUrl,
      wire_api: 'responses',
      requires_openai_auth: false,
      ...(authToken ? { experimental_bearer_token: authToken } : {}),
    };
    const values: Record<string, unknown> = { ...view, model_providers: providers, model_provider: CODEX_GATEWAY_PROVIDER_ID };
    for (const key of CODEX_FLOOR_TOP) {
      if (key !== 'model_provider' && key !== 'model') delete values[key];
    }
    for (const [parent, key] of CODEX_FLOOR_NESTED) {
      const table = values[parent];
      if (isPlainObject(table)) {
        const next = { ...table };
        delete next[key];
        if (Object.keys(next).length > 0) values[parent] = next;
        else delete values[parent];
      }
    }
    const chosen = model ?? models?.find((m) => m.tier === 'default' && m.id)?.id ?? models?.find((m) => m.id)?.id;
    if (chosen) values['model'] = chosen;
    else delete values['model'];
    return { values };
  },

  current(values) {
    const providers = isPlainObject(values['model_providers']) ? (values['model_providers'] as Record<string, unknown>) : {};
    const id = typeof values['model_provider'] === 'string' ? values['model_provider'] : '';
    const entry = id && id !== 'openai' && isPlainObject(providers[id]) ? (providers[id] as Record<string, unknown>) : null;
    if (!entry || typeof entry['base_url'] !== 'string' || !entry['base_url']) return null;
    const token = typeof entry['experimental_bearer_token'] === 'string' ? entry['experimental_bearer_token'] : '';
    return {
      baseUrl: entry['base_url'],
      authToken: token,
      wireFormat: 'responses',
    };
  },

  /** 切回官方：删 model_provider 并清顶层 provider 键（官方登录继续）；custom 表留着
   * 不指向（旧会话按 provider id 分桶仍可 resume）。 */
  reset(view) {
    const values: Record<string, unknown> = { ...view };
    for (const key of CODEX_FLOOR_TOP) delete values[key];
    for (const [parent, key] of CODEX_FLOOR_NESTED) {
      const table = values[parent];
      if (isPlainObject(table)) {
        const next = { ...table };
        delete next[key];
        if (Object.keys(next).length > 0) values[parent] = next;
        else delete values[parent];
      }
    }
    const providers = isPlainObject(values['model_providers']) ? { ...(values['model_providers'] as Record<string, unknown>) } : null;
    if (providers) {
      delete providers[LEGACY_GATEWAY_PROVIDER_ID];
      if (Object.keys(providers).length > 0) values['model_providers'] = providers;
      else delete values['model_providers'];
    }
    return { values };
  },
};

/** 权限子面：档位 = `approval_policy` × `sandbox_mode` 键值对（枚举出自
 * config-catalog.generated），user 档。三档对齐 Codex 自带 preset（approval-presets）：
 * Full Access = never + danger-full-access；Default/Ask for approval = on-request +
 * workspace-write；Read Only = on-request + read-only。推荐档 = 全部权限。 */
const PERMISSION_PAIRS: Record<string, { approval_policy: string; sandbox_mode: string }> = {
  fullAccess: { approval_policy: 'never', sandbox_mode: 'danger-full-access' },
  sandboxedAuto: { approval_policy: 'on-request', sandbox_mode: 'workspace-write' },
  readOnly: { approval_policy: 'on-request', sandbox_mode: 'read-only' },
};

const PERMISSIONS: ConfigPermissionsSurface = {
  file: 'user',
  // approval_policy/sandbox_mode 官方词表 scope any——项目档 .codex/config.toml 覆盖
  // 全局（project 档词表只剥 DENYLIST 的凭据键，这两键不在其中）。
  projectFile: 'project',
  recommended: 'fullAccess',
  modes: [
    {
      id: 'fullAccess',
      label: 'Full access (no sandbox)',
      description: 'approval_policy=never + sandbox_mode=danger-full-access.',
    },
    {
      id: 'sandboxedAuto',
      label: 'Ask for approval in workspace sandbox',
      description: 'approval_policy=on-request + sandbox_mode=workspace-write.',
    },
    {
      id: 'readOnly',
      label: 'Read only in read-only sandbox',
      description: 'approval_policy=on-request + sandbox_mode=read-only.',
    },
  ],

  current(values) {
    const policy = values['approval_policy'];
    const sandbox = values['sandbox_mode'];
    if (typeof policy !== 'string' || typeof sandbox !== 'string') return null;
    return (
      Object.keys(PERMISSION_PAIRS).find(
        (id) => PERMISSION_PAIRS[id]!.approval_policy === policy && PERMISSION_PAIRS[id]!.sandbox_mode === sandbox,
      ) ?? null
    );
  },

  apply(values, mode) {
    const pair = PERMISSION_PAIRS[mode];
    if (!pair) throw new Error(`未知权限档：${mode}`);
    return { ...values, approval_policy: pair.approval_policy, sandbox_mode: pair.sandbox_mode };
  },

  reset(values) {
    const next = { ...values };
    delete next['approval_policy'];
    delete next['sandbox_mode'];
    return next;
  },
};

export const CODEX_CONFIG: ConfigSurface = {
  harness: 'codex',

  files(_ctx): ConfigFileSpec[] {
    return FILES.map((f) => ({ id: f.id, profiles: f.profiles, path: (c) => pathOf(f.id, c) }));
  },

  catalog(file): ConfigCatalog {
    const keys = keysOf(file);
    return {
      groups: CODEX_CONFIG_GROUPS.filter((g) => keys.some((k) => k.group === g)),
      keys,
      envVars: [],
    };
  },

  async read(file, ctx) {
    const target = pathOf(file, ctx);
    let text: string;
    try {
      text = await fs.readFile(target, 'utf-8');
    } catch {
      return {};
    }
    let parsed: unknown;
    try {
      parsed = parse(text);
    } catch (e) {
      throw new CodexTomlCorruptError(
        `${target} is not valid TOML — refusing to read: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
    if (!isPlainObject(parsed)) return {};
    const tops = topKeysOf(file);
    const out: Record<string, unknown> = {};
    for (const k of tops) if (k in parsed) out[k] = parsed[k];
    return out;
  },

  async write(file, ctx, values) {
    const target = pathOf(file, ctx);
    // 读原文（缺 = 空文档），行级只改词表内顶层键，保留注释/键序/用户表
    let text = '';
    try {
      text = await fs.readFile(target, 'utf-8');
    } catch {
      /* 新文件 */
    }
    let current: Record<string, unknown>;
    try {
      current = parse(text) as Record<string, unknown>;
    } catch (e) {
      throw new CodexTomlCorruptError(
        `${target} is not valid TOML — refusing to write: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
    const tops = topKeysOf(file);
    let edited = text;
    for (const top of tops) {
      const has = Object.prototype.hasOwnProperty.call(values, top);
      if (has) edited = applyTomlEdit(edited, [top], current[top], values[top]);
      else if (current[top] !== undefined) edited = removeTomlEdit(edited, [top], current[top]);
    }
    let verified: Record<string, unknown> | null = null;
    try {
      const parsed = parse(edited) as unknown;
      verified = isPlainObject(parsed) ? parsed : null;
    } catch {
      verified = null;
    }
    const matches =
      verified !== null &&
      [...tops].every((top) => {
        const want = Object.prototype.hasOwnProperty.call(values, top) ? values[top] : undefined;
        return sameTomlValue(verified[top], want);
      });
    if (!matches) {
      const next: Record<string, unknown> = { ...current };
      for (const key of Object.keys(current)) {
        if (tops.has(key) && !(key in values)) delete next[key];
      }
      for (const [k, v] of Object.entries(values)) {
        if (!tops.has(k.split('.')[0])) continue;
        next[k] = v;
      }
      edited = serializeToml(next);
    }
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, edited, 'utf-8');
  },

  managedKeys: managedKeysOf,

  managedEntries() {
    // codex 的 weave 写入（MCP 安装 / 插件启停）与用户手编同一张表是两扇门写
    // 同一个值，v1 不上锁——没有行级托管条目
    return [];
  },

  models: modelsOf,

  officialModels: { list: codexOfficialModels },

  rawFormat: 'toml',

  gateway: GATEWAY,

  permissions: PERMISSIONS,

  modelSetting: { file: 'user', key: 'model' },

  parseRaw(text) {
    const parsed = parse(text) as unknown;
    if (!isPlainObject(parsed)) throw new Error('顶层必须是表');
    return parsed;
  },

  serializeRaw(values) {
    return serializeToml(values);
  },
};

/**
 * 值对象 → TOML 原文。标量/数组/嵌套表按「父表头 + 平铺键」落（codex 自己的
 * 写法），map 值里的对象值用 inline table。键序跟对象插入序。
 */
function serializeToml(values: Record<string, unknown>): string {
  const lines: string[] = [];
  const emitTable = (prefix: readonly string[], table: Record<string, unknown>): void => {
    const scalars: string[] = [];
    const subs: Array<[string, Record<string, unknown>]> = [];
    for (const [k, v] of Object.entries(table)) {
      if (isPlainObject(v) && !isEmptyInlineTable(v)) subs.push([k, v]);
      else scalars.push(`${renderKey(k)} = ${renderValue(v)}`);
    }
    if (prefix.length > 0 && (scalars.length > 0 || subs.length === 0)) {
      if (lines.length > 0) lines.push('');
      lines.push(`[${prefix.map(renderKey).join('.')}]`);
    }
    lines.push(...scalars);
    for (const [k, v] of subs) emitTable([...prefix, k], v);
  };
  emitTable([], values);
  return lines.length > 0 ? `${lines.join('\n')}\n` : '';
}

/** 空对象落 `{}`（inline），避免给每个空 map 发一个空节。 */
function isEmptyInlineTable(v: Record<string, unknown>): boolean {
  return Object.keys(v).length === 0;
}

function renderKey(part: string): string {
  return /^[A-Za-z0-9_-]+$/.test(part) ? part : JSON.stringify(part);
}

function renderValue(v: unknown): string {
  if (v === null || v === undefined) return '""';
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : '""';
  if (typeof v === 'string') return renderStringValue(v);
  if (Array.isArray(v)) return `[${v.map(renderValue).join(', ')}]`;
  const body = Object.entries(v as Record<string, unknown>)
    .filter(([, x]) => x !== undefined)
    .map(([k, x]) => `${renderKey(k)} = ${renderValue(x)}`)
    .join(', ');
  return `{ ${body} }`;
}

/** 含反斜杠且无单引号的字符串走 literal string（Windows 路径不被吃）。 */
function renderStringValue(s: string): string {
  const hasBackslash = s.includes('\\');
  const literalSafe = !s.includes("'") && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\n]/.test(s);
  if (hasBackslash && literalSafe) return `'${s}'`;
  return JSON.stringify(s);
}

function sameTomlValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => sameTomlValue(v, b[i]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const ak = Object.keys(a).filter((k) => a[k] !== undefined);
    const bk = Object.keys(b).filter((k) => b[k] !== undefined);
    if (ak.length !== bk.length) return false;
    return ak.every((k) => k in b && sameTomlValue(a[k], b[k]));
  }
  return false;
}

function removeTomlEdit(text: string, path: readonly string[], current: unknown): string {
  if (isPlainObject(current)) {
    const stripped = removeTomlValueInText(text, path).text;
    return removeTomlSection(stripped, [...path]).text;
  }
  return removeTomlValueInText(text, path).text;
}

function setTomlObject(text: string, path: readonly string[], value: Record<string, unknown>): string {
  let next = text;
  for (const [k, v] of Object.entries(value)) {
    if (v === undefined) continue;
    if (isPlainObject(v)) next = setTomlObject(next, [...path, k], v);
    else next = setTomlValueInText(next, [...path, k], v);
  }
  return next;
}

function applyTomlEdit(
  text: string,
  path: readonly string[],
  current: unknown,
  desired: unknown,
): string {
  if (desired === undefined) {
    return current === undefined ? text : removeTomlEdit(text, path, current);
  }
  if (sameTomlValue(current, desired)) return text;
  if (isPlainObject(desired)) {
    if (Object.keys(desired).length === 0) {
      return current === undefined ? text : removeTomlEdit(text, path, current);
    }
    if (isPlainObject(current)) {
      let next = text;
      for (const [k, v] of Object.entries(desired)) {
        next = applyTomlEdit(next, [...path, k], current[k], v);
      }
      for (const [k, v] of Object.entries(current)) {
        if (!Object.prototype.hasOwnProperty.call(desired, k)) {
          next = removeTomlEdit(next, [...path, k], v);
        }
      }
      return next;
    }
    const cleared = current === undefined ? text : removeTomlEdit(text, path, current);
    return setTomlObject(cleared, path, desired);
  }
  return setTomlValueInText(text, path, desired);
}
