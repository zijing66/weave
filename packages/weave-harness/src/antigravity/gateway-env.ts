import { readFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { agyHome, agySharedConfigDir } from './home.js';

/**
 * agy 网关凭据的 spawn 时注入（进程级 env，等价 cc-switch 的 wrapper 语义，绝不
 * 写系统环境变量）。**唯一持久化落点 = `~/.gemini/config/config.json` 顶层
 * `gateway` 键**（cc-switch 同一落点，两工具共存互认；serde 字段族
 * apiKey/enabled/url/wireProtocol/customHeaders/defaultModel）。注意三条实测
 * 纪律（1.5.25，2026-12-07 活体）：
 *  - settings.json 的 env 块 agy 不读（写进去是死数据）；
 *  - config.json gateway 的远程 http url 被 https 闸明拒（`Ignoring admin
 *    settings: ... uses plain http to a non-loopback host`）——**生成路由不受该
 *    闸管，靠 `GOOGLE_GEMINI_BASE_URL` env 指路**（http 内网网关由此可行）；
 *  - `modelProvider=gemini` 时宿主硬性要求 `GEMINI_API_KEY` env（缺它 exit 1
 *    秒退）。
 * 默认模型恒为宿主内置 `gemini-3.1-pro-preview`（无可改键，实测 settings 顶层
 * model / lastSelectedCascadeModel / gateway.defaultModel / TIER_* env 全不顶），
 * 网关模型必须显式 `--model` 传入——`agyGatewayModelOf` 供 launchArgs 拼。
 */

const execFileAsync = promisify(execFile);

/** 旧版网关 env 族（AGY_LLM_GATEWAY_*，要求 https、已被 config.json gateway 取代）。 */
const LEGACY_GATEWAY_ENV_KEYS = [
  'AGY_LLM_GATEWAY_URL',
  'AGY_LLM_GATEWAY_API_KEY',
  'AGY_LLM_GATEWAY_WIRE_PROTOCOL',
  'AGY_LLM_GATEWAY_MODELS',
  'AGY_LLM_GATEWAY_HEADERS',
  'AGY_LLM_GATEWAY_CA_CERT',
] as const;

/** 共享配置面（`~/.gemini/config/config.json`，与 hooks/permissions 同目录）。 */
function sharedConfigFile(homedir?: string): string {
  return path.join(agySharedConfigDir(homedir), 'config.json');
}

interface AgyGateway {
  enabled?: boolean;
  url?: string;
  apiKey?: string;
  defaultModel?: string;
}

async function readGatewayFromSharedConfig(): Promise<AgyGateway | null> {
  try {
    const parsed = JSON.parse(await readFile(sharedConfigFile(), 'utf-8')) as Record<string, unknown>;
    const gw = parsed['gateway'];
    if (gw && typeof gw === 'object' && !Array.isArray(gw)) return gw as AgyGateway;
  } catch {
    // 无文件 / 坏 JSON = 未配网关
  }
  return null;
}

async function readUserEnvWin32(): Promise<Record<string, string>> {
  try {
    const { stdout } = await execFileAsync('reg', ['query', 'HKCU\\Environment']);
    const out: Record<string, string> = {};
    // reg query 行形：`    GEMINI_API_KEY    REG_SZ    <value>`
    for (const m of stdout.matchAll(/^(\s*)(\w[\w ]*\w)\s+REG(?:_EXPAND)?_SZ\s+(.*)$/gm)) {
      out[m[2]!.trim()] = m[3]!.trim();
    }
    return out;
  } catch {
    return {};
  }
}

/** 进程 env 缺的网关键从用户级注册表补（win32；POSIX 由 shell profile 提供）。 */
async function fallbackUserEnv(keys: readonly string[]): Promise<Record<string, string>> {
  if (process.platform !== 'win32') return {};
  const missing = keys.filter((k) => !process.env[k]);
  if (missing.length === 0) return {};
  const userEnv = await readUserEnvWin32();
  const out: Record<string, string> = {};
  for (const k of missing) {
    if (userEnv[k]) out[k] = userEnv[k];
  }
  return out;
}

/** 产出 agy spawn 注入 env：config.json gateway 优先，缺的键回落用户级注册表。 */
export async function agyLaunchEnv(): Promise<Record<string, string>> {
  const gw = await readGatewayFromSharedConfig();
  if (!gw?.enabled || !gw.url) {
    // 未配网关：只兜 GEMINI_API_KEY 硬闸（modelProvider=gemini 缺它秒退），
    // 并显式清掉 AGY_LLM_GATEWAY_* 旧族（daemon 冻结 env 的残留会引 agy 走
    // 旧路由——cc-switch apply 同款清理）。
    const clear: Record<string, string> = {};
    for (const k of LEGACY_GATEWAY_ENV_KEYS) {
      if (process.env[k] !== undefined) clear[k] = '';
    }
    return { ...clear, ...(await fallbackUserEnv(['GEMINI_API_KEY'])) };
  }
  const out: Record<string, string> = {
    // 旧 env 族显式清零（daemon 冻结 env 的 https 旧值会引 agy 走死路由——
    // config.json gateway 才是唯一事实源，cc-switch apply 同款清理）
    ...Object.fromEntries(LEGACY_GATEWAY_ENV_KEYS.filter((k) => process.env[k] !== undefined).map((k) => [k, ''])),
    GOOGLE_GEMINI_BASE_URL: gw.url,
    ...(gw.apiKey ? { GEMINI_API_KEY: gw.apiKey } : {}),
  };
  // 值相同的键不重复注入；不同的覆盖——daemon 冻结 env 里的旧值（12-02 的注册表
  // 快照）不等于用户此刻在 config.json 里配的真值，gateway 键才是唯一事实源。
  for (const k of ['GOOGLE_GEMINI_BASE_URL', 'GEMINI_API_KEY']) {
    if (process.env[k] === out[k]) delete out[k];
  }
  return out;
}

/**
 * 网关默认模型名（供 launchFlags / headlessFlags 拼 `--model`）：config.json
 * `models.defaultModelId`（cc-switch 同落点）→ legacy `gateway.defaultModel` →
 * settings.json `customModels` 首键兜底（旧版 weave 写法）。agy 内置默认
 * gemini-3.1-pro-preview 多数网关不认（400），宁传错用户模型也不传必错的内置默认。
 */
export async function agyGatewayModelOf(): Promise<string | null> {
  const gw = await readGatewayFromSharedConfig();
  if (gw?.enabled) {
    try {
      const raw = JSON.parse(await readFile(sharedConfigFile(), 'utf-8')) as Record<string, unknown>;
      const block = raw['models'];
      if (block && typeof block === 'object' && !Array.isArray(block)) {
        const def = (block as Record<string, unknown>)['defaultModelId'];
        if (typeof def === 'string' && def) return def;
      }
    } catch {
      // 坏 JSON = 继续走旧键回落
    }
    if (gw.defaultModel) return gw.defaultModel;
  }
  try {
    const raw = JSON.parse(await readFile(path.join(agyHome(), 'settings.json'), 'utf-8')) as Record<
      string,
      unknown
    >;
    const custom = raw['customModels'];
    if (raw['modelProvider'] === 'gemini' && custom && typeof custom === 'object' && !Array.isArray(custom)) {
      const first = Object.keys(custom)[0];
      if (first) return first;
    }
  } catch {
    // settings 读不到就到这为止
  }
  return null;
}
