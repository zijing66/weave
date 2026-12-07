import { readFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import os from 'node:os';
import { agyHome } from './home.js';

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

/** 共享配置面（`~/.gemini/config/config.json`，与 hooks/permissions 同目录）。 */
function sharedConfigFile(homedir?: string): string {
  const base = homedir ?? process.env.AGY_SHARED_HOME ?? os.homedir();
  return path.join(base, '.gemini', 'config', 'config.json');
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
    // 未配网关：只兜 GEMINI_API_KEY 硬闸（modelProvider=gemini 缺它秒退）
    return fallbackUserEnv(['GEMINI_API_KEY']);
  }
  const out: Record<string, string> = {
    GOOGLE_GEMINI_BASE_URL: gw.url,
    ...(gw.apiKey ? { GEMINI_API_KEY: gw.apiKey } : {}),
  };
  // 进程 env 已有的不覆盖（用户显式 export 过的优先）
  for (const k of Object.keys(out)) {
    if (process.env[k]) delete out[k];
  }
  return out;
}

/**
 * 网关默认模型名（供 launchFlags 拼 `--model`）：config.json gateway.defaultModel
 * → settings.json customModels 首键兜底。兜底必要：cc-switch apply 会整档重写
 * config.json、抹掉非它管的键（2026-12-07 实测 14:43 抹掉 defaultModel），而
 * settings 的 customModels 不被它动——用户配的模型清单就是「网关里有的模型」。
 * agy 内置默认 gemini-3.1-pro-preview 多数网关不认（400），宁传错用户模型也
 * 不传必错的内置默认。
 */
export async function agyGatewayModelOf(): Promise<string | null> {
  const gw = await readGatewayFromSharedConfig();
  if (gw?.enabled && gw.defaultModel) return gw.defaultModel;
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
