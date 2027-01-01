import { execFile } from 'node:child_process';
import fs, { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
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
import { fetchGatewayModels } from '../shared/model-fetch.js';
import { agyBinPath } from './bin-path.js';
import { agyHome, agySharedConfigDir } from './home.js';

type FileCtx = { projectPath: string | null; homedir: string };

/**
 * agy 配置面：两份 JSON 档。
 *  - `user` = `~/.gemini/antigravity-cli/settings.json`（modelProvider /
 *    customModels / statusLine 等宿主自有键）；
 *  - `global` = `~/.gemini/config/config.json`——共享配置面（hooks/permissions
 *    同目录），**网关凭据的持久化落点**（顶层 `gateway` + `models` 键，cc-switch
 *    同一落点与键形，两工具共存互认）。
 * 实测纪律（1.5.25，2026-12-07）：settings.json 的 env 块 agy 不读（写进去是死
 * 数据）；gateway 的远程 http url 被 https 闸拒——生成路由靠
 * `GOOGLE_GEMINI_BASE_URL` env（spawn 注入，见 gateway-env.ts）指路。未知键
 * write 原样保留（§17）。
 */

const FILES: ReadonlyArray<{ id: ConfigFileId; profiles: boolean }> = [
  { id: 'user', profiles: true },
  { id: 'global', profiles: false },
];

function pathOf(id: ConfigFileId, ctx: FileCtx): string {
  if (id === 'user') return path.join(agyHome(ctx.homedir), 'settings.json');
  if (id === 'global') return path.join(agySharedConfigDir(ctx.homedir), 'config.json');
  return '';
}

/** settings.json 词表（v1 最小集；customModels 的 shape:map + fields 供 web 逐项编辑器）。 */
const USER_KEYS: readonly ConfigKeySpec[] = [
  {
    key: 'modelProvider',
    group: 'model',
    type: 'string',
    options: ['gemini'],
    description: 'Model provider. Only "gemini" is recognized; other values fall back to OAuth.',
    scope: 'user',
  },
  {
    key: 'customModels',
    group: 'model',
    type: 'object',
    shape: 'map',
    fields: [
      { name: 'modelName', type: 'string' },
      { name: 'url', type: 'string' },
      { name: 'displayName', type: 'string' },
      { name: 'thinkingLevel', type: 'string', options: ['low', 'medium', 'high', 'xhigh', 'max'] },
      {
        name: 'modelFeatures',
        type: 'object',
        description: 'supportsThinking / supportsToolCalls / supportsImages (booleans)',
      },
    ],
    description:
      'Custom models keyed by model name. The key IS the model name (not an arbitrary alias).',
    scope: 'user',
  },
  {
    key: 'toolPermission',
    group: 'permissions',
    type: 'string',
    options: ['always-proceed', 'request-review', 'strict', 'proceed-in-sandbox'],
    description: 'Default tool permission policy (--settings enumerated, 1.5.25).',
    scope: 'user',
  },
] as const;

/** customModels 的逐模型字段表（词表条目与 gateway 子面 modelFields 共用同一份）。 */
const CUSTOM_MODEL_FIELDS = USER_KEYS.find((k) => k.key === 'customModels')!.fields!;

/** config.json（global 档）词表：gateway 键族（cc-switch 同形）。 */
const GLOBAL_KEYS: readonly ConfigKeySpec[] = [
  {
    key: 'gateway.enabled',
    group: 'gateway',
    type: 'boolean',
    description: 'Enable the enterprise model gateway.',
    scope: 'global',
  },
  {
    key: 'gateway.url',
    group: 'gateway',
    type: 'string',
    description:
      'Gateway endpoint. genai wire protocol appends /v1beta/models/<model>:streamGenerateContent.',
    scope: 'global',
  },
  {
    key: 'gateway.apiKey',
    group: 'gateway',
    type: 'string',
    description: 'Gateway credential (sent via customHeaders, e.g. x-goog-api-key).',
    scope: 'global',
  },
  {
    key: 'gateway.wireProtocol',
    group: 'gateway',
    type: 'string',
    options: ['genai', 'openai'],
    description: 'Gateway wire protocol. "the OpenAI protocol needs an endpoint URL".',
    scope: 'global',
  },
  {
    key: 'gateway.defaultModel',
    group: 'gateway',
    type: 'string',
    description:
      'Model weave passes via --model at launch (agy built-in default gemini-3.1-pro-preview is not recognized by most gateways).',
    scope: 'global',
  },
  {
    key: 'gateway.customHeaders',
    group: 'gateway',
    type: 'object',
    shape: 'map',
    valueType: 'string',
    description: 'Extra HTTP headers for gateway requests (e.g. x-goog-api-key).',
    scope: 'global',
  },
  {
    key: 'models',
    group: 'gateway',
    type: 'object',
    fields: [
      { name: 'defaultModelId', type: 'string' },
      { name: 'list', type: 'array' },
    ],
    description: 'Gateway model catalog (defaultModelId + list of model entries).',
    scope: 'global',
  },
] as const;

const KEYS_BY_FILE: Record<'user' | 'global', readonly ConfigKeySpec[]> = {
  user: USER_KEYS,
  global: GLOBAL_KEYS,
};

function topKeysOf(keys: readonly ConfigKeySpec[]): Set<string> {
  return new Set(keys.map((k) => k.key.split('.')[0]));
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

async function readJson(file: string): Promise<Record<string, unknown>> {
  let text: string;
  try {
    text = await fs.readFile(file, 'utf-8');
  } catch {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {};
  }
  return isPlainObject(parsed) ? parsed : {};
}

/**
 * 模型列表 + 连通性测试。表单给了 baseUrl/凭据就用表单值（保存前可测），否则
 * 从 global 档 gateway 键取。清单优先问网关自己的接口（先 OpenAI 口径
 * `/v1/models` 再 GenAI `/v1beta/models`，多数网关两个都没有），拿不到回落
 * `customModels`（user 档）+ `gateway.defaultModel`（global 档）的本地清单；
 * 连通性按 wireProtocol 真发一发（openai = chat/completions、genai =
 * generateContent），test 模式打不通抛错、list 模式不丢清单。
 */
async function modelsOf(input: {
  values: Record<string, unknown>;
  file?: ConfigFileId;
  homedir?: string;
  baseUrl?: string | null;
  apiKey?: string | null;
  modelsUrl?: string | null;
  wireFormat?: string | null;
  timeoutMs?: number;
  mode?: 'test' | 'list';
  probeModel?: string;
}): Promise<{ models: ConfigModelOption[]; baseUrl: string; credential: 'ok' | 'set' | 'none' }> {
  const models: ConfigModelOption[] = [];
  const block = isPlainObject(input.values['models']) ? (input.values['models'] as Record<string, unknown>) : {};
  if (Array.isArray(block['list'])) {
    for (const item of block['list']) {
      if (!isPlainObject(item) || typeof item['modelId'] !== 'string') continue;
      const displayName = typeof item['displayName'] === 'string' ? item['displayName'] : null;
      models.push({
        id: item['modelId'],
        ...(displayName && displayName !== item['modelId'] ? { name: displayName } : {}),
      });
    }
  }
  let custom = input.values['customModels'];
  if (!isPlainObject(custom) && input.file === 'user') {
    try {
      const raw = JSON.parse(await readFile(path.join(agyHome(input.homedir), 'settings.json'), 'utf-8')) as Record<string, unknown>;
      custom = raw['customModels'];
    } catch {
      custom = null;
    }
  }
  if (isPlainObject(custom)) {
    for (const [name, spec] of Object.entries(custom)) {
      if (models.some((m) => m.id === name)) continue;
      const displayName = isPlainObject(spec) ? spec['displayName'] : null;
      models.push({
        id: name,
        ...(typeof displayName === 'string' && displayName ? { name: displayName } : {}),
      });
    }
  }
  const gw = isPlainObject(input.values['gateway']) ? (input.values['gateway'] as Record<string, unknown>) : {};
  const defaultModel =
    typeof block['defaultModelId'] === 'string' && block['defaultModelId']
      ? block['defaultModelId']
      : typeof gw['defaultModel'] === 'string' && gw['defaultModel']
        ? gw['defaultModel']
        : null;
  if (defaultModel && !models.some((m) => m.id === defaultModel)) {
    models.unshift({ id: defaultModel });
  }
  const baseUrl = input.baseUrl || (typeof gw['url'] === 'string' ? gw['url'] : '');
  const apiKey = input.apiKey || (typeof gw['apiKey'] === 'string' && gw['apiKey'] ? gw['apiKey'] : '');
  const wire = input.wireFormat || (gw['wireProtocol'] === 'openai' ? 'openai' : 'genai');
  const apiFormat = wire === 'openai' ? 'openai' : 'google-generative-ai';
  const customHeaders = isPlainObject(gw['customHeaders']) ? gw['customHeaders'] : {};
  const requestHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(customHeaders)) {
    if (typeof v === 'string') requestHeaders[k] = v;
  }
  // test 模式用表单草稿里的模型探测（清单还没落盘时也能验通）
  const testOnly = input.mode === 'test';
  const model = input.probeModel || models[0]?.id;
  const base = baseUrl.replace(/\/$/, '');

  if (!testOnly) {
    if (baseUrl && apiKey) {
      try {
        const remote = await fetchGatewayModels({
          baseUrl,
          apiKey,
          apiFormat,
          modelsUrl: input.modelsUrl,
          timeoutMs: input.timeoutMs ?? 8000,
          requestHeaders,
        });
        if (remote.length > 0) return { models: remote, baseUrl, credential: 'ok' };
      } catch (err) {
        if (input.modelsUrl?.trim()) throw err;
      }
    }
  }
  if (!baseUrl || !apiKey || !model) {
    return { models, baseUrl, credential: apiKey ? 'set' : 'none' };
  }
  const headers: Record<string, string> = { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey };
  if (wire === 'openai') headers['Authorization'] = `Bearer ${apiKey}`;
  for (const [k, v] of Object.entries(requestHeaders)) headers[k] = v;
  const probe = async (): Promise<void> => {
    let res: Response;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), input.timeoutMs ?? 15000);
      res =
        wire === 'openai'
          ? await fetch(`${base}/v1/chat/completions`, {
              method: 'POST',
              headers,
              signal: controller.signal,
              body: JSON.stringify({ model, max_tokens: 8, messages: [{ role: 'user', content: 'reply: ok' }] }),
            })
          : await fetch(`${base}/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
              method: 'POST',
              headers,
              signal: controller.signal,
              body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'reply: ok' }] }] }),
            });
      clearTimeout(timer);
    } catch (e) {
      throw new Error(`Gateway unreachable (${e instanceof Error ? e.message : e})`);
    }
    if (!res.ok) {
      const text = (await res.text().catch(() => '')).slice(0, 200);
      throw new Error(`Gateway responded ${res.status} for model "${model}"${text ? `: ${text}` : ''}`);
    }
  };
  try {
    await probe();
  } catch (e) {
    // 拉清单不因探测失败丢清单；测试模式如实抛
    if (testOnly) throw e;
    return { models, baseUrl, credential: 'set' };
  }
  return { models: testOnly ? [] : models, baseUrl, credential: 'ok' };
}

function agyOfficialModels(timeoutMs = 20_000): Promise<ConfigModelOption[]> {
  return new Promise((resolve, reject) => {
    const bin = agyBinPath() ?? 'agy';
    const env = { ...process.env };
    delete env['GEMINI_API_KEY'];
    delete env['GOOGLE_GEMINI_BASE_URL'];
    execFile(
      bin,
      ['models'],
      { timeout: timeoutMs, windowsHide: true, cwd: os.tmpdir(), env, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          const detail = String(stderr || '').trim() || err.message;
          reject(new Error(`Antigravity models failed: ${detail.slice(0, 300)}`));
          return;
        }
        const names = new Map<string, string>();
        for (const line of String(stdout).split(/\r?\n/)) {
          const tab = line.indexOf('\t');
          if (tab <= 0) continue;
          const id = line.slice(0, tab).trim();
          const name = line.slice(tab + 1).trim();
          if (!/^[A-Za-z0-9._/:-]+$/.test(id) || !name || /[\u0000-\u001f\u007f]/.test(name)) continue;
          if (!names.has(id)) names.set(id, name);
        }
        resolve([...new Set(names.values())].map((name) => ({ id: name })));
      },
    );
  });
}

function normalizedGatewayUrl(raw: string): string {
  let url = raw.trim().replace(/\/+$/, '');
  for (const suffix of ['/v1beta', '/v1']) {
    if (url.endsWith(suffix)) {
      url = url.slice(0, -suffix.length).replace(/\/+$/, '');
      break;
    }
  }
  return url;
}

/** 网关子面（首装引导/配置页网关步骤）：落 global 档（config.json），键形对齐 cc-switch：
 * 第三方卡 = `gateway.{enabled,url,apiKey,wireProtocol,customHeaders}` + `models.{defaultModelId,list}`；
 * 官方 = 两者整块清掉（回 OAuth）。settings.json 只撤旧版写的 modelProvider（cc-switch 同口径，网关模式模型取自 config.json）。 */
const GATEWAY: ConfigGatewaySurface = {
  file: 'global',
  wireFormats: [
    { id: 'genai', label: 'GenAI (generateContent)', apiFormat: 'google-generative-ai' },
    { id: 'openai', label: 'OpenAI (chat/completions)', apiFormat: 'openai' },
  ],
  defaultWireFormat: 'genai',
  // 档案清单按逐项字段表编辑（字段表与词表共用同一份）。
  modelFields: CUSTOM_MODEL_FIELDS,
  sideFiles: ['user'],

  configured(values) {
    const gw = isPlainObject(values['gateway']) ? (values['gateway'] as Record<string, unknown>) : {};
    const enabled = gw['enabled'] === true;
    const url = typeof gw['url'] === 'string' && gw['url'] ? gw['url'] : null;
    const key = typeof gw['apiKey'] === 'string' && gw['apiKey'] ? gw['apiKey'] : null;
    if (enabled && url && key) return { state: 'ok' };
    return {
      state: 'pending',
      detail: !enabled ? 'gateway disabled' : url ? 'missing apiKey' : key ? 'missing url' : undefined,
    };
  },

  apply({ view, baseUrl, authToken, model, models, wireFormat }) {
    if (!baseUrl) return { values: view };
    const wire = wireFormat === 'genai' || wireFormat === 'openai' ? wireFormat : this.defaultWireFormat;
    const prevGw = isPlainObject(view['gateway']) ? (view['gateway'] as Record<string, unknown>) : {};
    const gw: Record<string, unknown> = {
      enabled: true,
      url: normalizedGatewayUrl(baseUrl),
      ...(authToken ? { apiKey: authToken } : {}),
      wireProtocol: wire,
    };
    const headers = isPlainObject(prevGw['customHeaders']) ? { ...(prevGw['customHeaders'] as Record<string, unknown>) } : {};
    if (wire === 'genai' && authToken && !Object.keys(headers).some((k) => k.toLowerCase() === 'x-goog-api-key')) {
      headers['x-goog-api-key'] = authToken;
    }
    if (Object.keys(headers).length > 0) gw['customHeaders'] = headers;

    const values: Record<string, unknown> = { ...view, gateway: gw };
    const entries: Array<Record<string, unknown>> = [];
    for (const m of models ?? []) {
      if (!m.id) continue;
      entries.push({
        modelId: m.id,
        ...(m.name && m.name !== m.id ? { displayName: m.name } : {}),
      });
    }
    const dflt = model ?? models?.find((m) => m.tier === 'default' && m.id)?.id;
    if (dflt && !entries.some((e) => e['modelId'] === dflt)) entries.unshift({ modelId: dflt });
    if (entries.length > 0) {
      values['models'] = { defaultModelId: dflt ?? (entries[0]!['modelId'] as string), list: entries };
    } else {
      delete values['models'];
    }
    return {
      values,
      sideEffects: [{ file: 'user', values: { modelProvider: undefined } }],
    };
  },

  current(values) {
    const gw = isPlainObject(values['gateway']) ? (values['gateway'] as Record<string, unknown>) : {};
    if (gw['enabled'] !== true) return null;
    const url = typeof gw['url'] === 'string' ? gw['url'] : '';
    if (!url) return null;
    const key = typeof gw['apiKey'] === 'string' ? gw['apiKey'] : '';
    const wf = gw['wireProtocol'] === 'openai' ? 'openai' : 'genai';
    return { baseUrl: url, authToken: key, wireFormat: wf };
  },

  /** 切回官方：清 gateway 与 models 两块（回 OAuth 登录），并撤掉旧版 weave 写的
   * modelProvider=gemini（留着会让 agy 走 gemini 硬闸要 GEMINI_API_KEY）。 */
  reset(view) {
    const values: Record<string, unknown> = { ...view };
    delete values['gateway'];
    delete values['models'];
    return {
      values,
      sideEffects: [{ file: 'user', values: { modelProvider: undefined } }],
    };
  },
};

/** 权限子面：单键 `toolPermission`（`--settings` 实测枚举，1.5.25），user 档。
 * CLI 旗标 --dangerously-skip-permissions 是会话级，持久化键只有这一个。 */
const PERMISSIONS: ConfigPermissionsSurface = {
  file: 'user',
  recommended: 'always-proceed',
  modes: [
    {
      id: 'always-proceed',
      label: 'Always proceed (full access)',
      description: 'Proceed without asking (recommended).',
    },
    { id: 'request-review', label: 'Request review', description: 'Ask before applying changes.' },
    { id: 'strict', label: 'Strict', description: 'Ask for every tool use.' },
    { id: 'proceed-in-sandbox', label: 'Proceed in sandbox', description: 'Proceed; sandboxed tool use.' },
  ],

  current(values) {
    const mode = values['toolPermission'];
    return typeof mode === 'string' && this.modes.some((m) => m.id === mode) ? mode : null;
  },

  apply(values, mode) {
    if (!this.modes.some((m) => m.id === mode)) throw new Error(`未知权限档：${mode}`);
    return { ...values, toolPermission: mode };
  },

  reset(values) {
    const next = { ...values };
    delete next['toolPermission'];
    return next;
  },
};

export const ANTIGRAVITY_CONFIG: ConfigSurface = {
  harness: 'antigravity',

  files(_ctx): ConfigFileSpec[] {
    return FILES.map((f) => ({ id: f.id, profiles: f.profiles, path: (c) => pathOf(f.id, c) }));
  },

  catalog(file): ConfigCatalog {
    const keys = file === 'global' ? GLOBAL_KEYS : USER_KEYS;
    return { groups: [...new Set(keys.map((k) => k.group))], keys, envVars: [] };
  },

  async read(file, ctx) {
    const target = pathOf(file, ctx);
    if (!target) return {};
    const parsed = await readJson(target);
    const tops = topKeysOf(KEYS_BY_FILE[file as 'user' | 'global'] ?? USER_KEYS);
    const out: Record<string, unknown> = {};
    for (const k of tops) if (k in parsed) out[k] = parsed[k];
    return out;
  },

  async write(file, ctx, values) {
    const target = pathOf(file, ctx);
    if (!target) return;
    const keys = KEYS_BY_FILE[file as 'user' | 'global'] ?? USER_KEYS;
    const current = await readJson(target);
    const tops = topKeysOf(keys);
    const next: Record<string, unknown> = { ...current };
    for (const key of Object.keys(current)) {
      if (tops.has(key) && !(key in values)) delete next[key];
    }
    for (const [k, v] of Object.entries(values)) {
      if (!tops.has(k.split('.')[0])) continue;
      next[k] = v;
    }
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, JSON.stringify(next, null, 2) + '\n', 'utf-8');
  },

  managedKeys() {
    return [];
  },

  managedEntries() {
    return [];
  },

  models: modelsOf,

  officialModels: { list: (input) => agyOfficialModels(input.timeoutMs) },

  rawFormat: 'json',

  gateway: GATEWAY,

  permissions: PERMISSIONS,

  // 默认模型落 global 档 models.defaultModelId（cc-switch 同落点；spawn 时经 --model 下发）。
  modelSetting: { file: 'global', key: 'models.defaultModelId', listFile: 'global' },

  parseRaw(text) {
    const parsed: unknown = JSON.parse(text);
    return isPlainObject(parsed) ? parsed : {};
  },

  serializeRaw(values) {
    return JSON.stringify(values, null, 2) + '\n';
  },
};
