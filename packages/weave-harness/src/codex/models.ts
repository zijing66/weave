import fs from 'node:fs/promises';
import path from 'node:path';
import { parse } from 'smol-toml';
import type { SessionModelsSurface } from '../driver.js';
import type { ModelAliasTarget } from '../claude/model-aliases.js';
import { resolveCodexCatalogPath } from './config.js';
import { codexConfigDir } from './home.js';

/**
 * Codex 的会话模型目录：TUI 的 `/model` 只认宿主模型目录里的模型（目录外的名字
 * 回「Model '<x>' is unavailable」，连 `--reasoning` 也一并拒），而目录来源随
 * provider 变（2027-01-01 实测 0.174）——
 * - `model_catalog_json` 配了 → 那份文件（自定义网关唯一的词表源，cc-switch 也写它）；
 * - 否则自定义 provider（`model_provider` 非 openai）→ 目录为空（宿主不读官方缓存）；
 * - 官方登录 → `$CODEX_HOME/models_cache.json`（TUI 自己刷新它）。
 * 两份文件同为 codex-rs ModelsResponse 形状（`models[].slug / display_name /
 * default_reasoning_level / supported_reasoning_levels[].effort / visibility`），
 * 每模型自带可调档位与默认档（`/model <模型>` 切过去落到该模型的默认档）。
 * 按文件指纹缓存：TUI 刷新缓存或用户改配置后的下一次会话列表即跟新，不起子进程。
 */

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** codex-rs ModelsResponse → 清单项（`visibility: "hide"` 的不列）。 */
function parseCatalog(parsed: unknown): ModelAliasTarget[] | null {
  const list = isPlainObject(parsed) ? parsed['models'] : null;
  if (!Array.isArray(list)) return null;
  const out: ModelAliasTarget[] = [];
  for (const item of list) {
    if (!isPlainObject(item) || typeof item['slug'] !== 'string' || !item['slug']) continue;
    if (item['visibility'] === 'hide') continue;
    const efforts = Array.isArray(item['supported_reasoning_levels'])
      ? item['supported_reasoning_levels']
          .map((e) => (isPlainObject(e) ? e['effort'] : null))
          .filter((e): e is string => typeof e === 'string' && !!e)
      : [];
    const defaultEffort = item['default_reasoning_level'];
    out.push({
      alias: item['slug'],
      actual: typeof item['display_name'] === 'string' && item['display_name'] ? item['display_name'] : item['slug'],
      ...(efforts.length > 0 ? { effortLevels: efforts } : {}),
      ...(typeof defaultEffort === 'string' && defaultEffort ? { defaultEffort } : {}),
    });
  }
  return out;
}

interface Loaded {
  /** 决定目录来源的键（config.toml 指纹 + 目录文件路径）。 */
  key: string;
  /** 目录文件指纹（特效失效用；config 变了但目录没变可复用解析结果）。 */
  fileKey: string;
  models: ModelAliasTarget[] | null;
}

async function fingerprint(file: string): Promise<string> {
  try {
    const s = await fs.stat(file);
    return `${s.mtimeMs}:${s.size}`;
  } catch {
    return 'none';
  }
}

async function loadCatalog(target: string): Promise<ModelAliasTarget[] | null> {
  try {
    return parseCatalog(JSON.parse(await fs.readFile(target, 'utf8')));
  } catch {
    return null;
  }
}

export function createCodexSessionModels(
  deps: { homedirOf?: (homedir: string) => string } = {},
): SessionModelsSurface {
  let cache: Loaded | null = null;
  return {
    harness: 'codex',
    async list({ homedir }) {
      const home = deps.homedirOf?.(homedir) ?? codexConfigDir(homedir);
      const configFile = path.join(home, 'config.toml');
      const configKey = await fingerprint(configFile);
      let values: Record<string, unknown> = {};
      if (configKey !== 'none') {
        try {
          const parsed = parse(await fs.readFile(configFile, 'utf8'));
          if (isPlainObject(parsed)) values = parsed;
        } catch {
          /* 损坏的 config 宿主也起不来——按默认 provider，不给目录 */
        }
      }
      const catalogPath = typeof values['model_catalog_json'] === 'string' ? values['model_catalog_json'].trim() : '';
      const provider = typeof values['model_provider'] === 'string' && values['model_provider'].trim()
        ? values['model_provider'].trim()
        : 'openai';
      let target: string | null = null;
      if (catalogPath) target = resolveCodexCatalogPath(catalogPath, homedir);
      else if (provider === 'openai') target = path.join(home, 'models_cache.json');
      const key = `${configKey}|${target ?? '-'}`;
      const fileKey = target ? await fingerprint(target) : 'none';
      if (cache && cache.key === key && cache.fileKey === fileKey) return cache.models;
      const models = target && fileKey !== 'none' ? await loadCatalog(target) : null;
      cache = { key, fileKey, models };
      return models;
    },
  };
}

export const CODEX_SESSION_MODELS: SessionModelsSurface = createCodexSessionModels();
