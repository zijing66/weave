import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  ConfigCatalog,
  ConfigFileId,
  ConfigFileSpec,
  ConfigKeySpec,
  ConfigModelOption,
  ConfigSurface,
} from '../driver.js';
import { agyHome } from './home.js';

type FileCtx = { projectPath: string | null; homedir: string };

/**
 * agy 配置面（第 2 阶段提前的最小切片——首装引导的网关表单要有写盘通道）：
 * settings.json 的词表只收引导要写的五键（modelProvider / customModels /
 * GEMINI_API_KEY / GOOGLE_GEMINI_BASE_URL env 两键）。全量词表（per-model
 * modelFeatures / sandbox 等）待第 2 阶段补全，未知键 write 原样保留（§17）。
 */

const FILES: ReadonlyArray<{ id: ConfigFileId; profiles: boolean }> = [
  { id: 'user', profiles: true },
];

function pathOf(id: ConfigFileId, ctx: FileCtx): string {
  if (id === 'user') return path.join(agyHome(ctx.homedir), 'settings.json');
  return '';
}

/** 词表（v1 最小集；customModels 的 shape:map + fields 供 web 逐项编辑器）。 */
const KEYS: readonly ConfigKeySpec[] = [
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
    key: 'env.GEMINI_API_KEY',
    group: 'auth',
    type: 'string',
    description: 'API key for gateway auth (the only key name agy recognizes).',
    scope: 'user',
  },
  {
    key: 'env.GOOGLE_GEMINI_BASE_URL',
    group: 'auth',
    type: 'string',
    description: 'Gateway base URL (without /v1beta — the client appends paths).',
    scope: 'user',
  },
] as const;

function topKeysOf(): Set<string> {
  return new Set(KEYS.map((k) => k.key.split('.')[0]));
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
 * 模型列表：agy 无可匿名调的 HTTP 模型接口（网关私有）——`customModels` 配了
 * 什么列什么，没配诚实回空（同 codex 的 model_catalog_json 口径）。「测一下」
 * 按钮对 agy 用 customModels 键的存在性代替连通性测试。
 */
async function modelsOf(input: {
  values: Record<string, unknown>;
}): Promise<{ models: ConfigModelOption[]; baseUrl: string; credential: string }> {
  const custom = input.values['customModels'];
  const models: ConfigModelOption[] = [];
  if (isPlainObject(custom)) {
    for (const [name, spec] of Object.entries(custom)) {
      const displayName = isPlainObject(spec) ? spec['displayName'] : null;
      models.push({
        id: name,
        ...(typeof displayName === 'string' && displayName ? { name: displayName } : {}),
      });
    }
  }
  const env = isPlainObject(input.values['env']) ? input.values['env'] : {};
  return {
    models,
    baseUrl: typeof env['GOOGLE_GEMINI_BASE_URL'] === 'string' ? env['GOOGLE_GEMINI_BASE_URL'] : '',
    credential: typeof env['GEMINI_API_KEY'] === 'string' && env['GEMINI_API_KEY'] ? 'set' : 'none',
  };
}

export const ANTIGRAVITY_CONFIG: ConfigSurface = {
  harness: 'antigravity',

  files(_ctx): ConfigFileSpec[] {
    return FILES.map((f) => ({ id: f.id, profiles: f.profiles, path: (c) => pathOf(f.id, c) }));
  },

  catalog(_file): ConfigCatalog {
    return { groups: ['model', 'auth'], keys: KEYS, envVars: [] };
  },

  async read(file, ctx) {
    const target = pathOf(file, ctx);
    if (!target) return {};
    const parsed = await readJson(target);
    const tops = topKeysOf();
    const out: Record<string, unknown> = {};
    for (const k of tops) if (k in parsed) out[k] = parsed[k];
    return out;
  },

  async write(file, ctx, values) {
    const target = pathOf(file, ctx);
    if (!target) return;
    const current = await readJson(target);
    const tops = topKeysOf();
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

  rawFormat: 'json',

  parseRaw(text) {
    const parsed: unknown = JSON.parse(text);
    return isPlainObject(parsed) ? parsed : {};
  },

  serializeRaw(values) {
    return JSON.stringify(values, null, 2) + '\n';
  },
};
