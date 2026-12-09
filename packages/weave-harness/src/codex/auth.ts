import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { parse as parseToml } from 'smol-toml';
import type { AuthProbeSurface } from '../driver.js';
import { codexHome } from './home.js';

/**
 * codex 认证态探测（轻判据，照 antigravity/auth.ts 范式：零 spawn、
 * 探不到 = unknown 不猜、全部不命中才判 none）：
 *  L1 自定义 provider：config.toml 的 model_provider 指向 model_providers.<id>
 *     且该条目带凭据（experimental_bearer_token 或 env_key）；
 *  L2 官方登录：~/.codex/auth.json 可解析且含 tokens / OPENAI_API_KEY 键
 *     （ChatGPT 登录 / API key 两种官方凭据形态）；
 *  L3 env 兜底：进程环境 OPENAI_API_KEY。
 */

type CodexAuthState = 'provider' | 'oauth' | 'env' | 'none' | 'unknown';

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

async function providerConfigured(home?: string): Promise<boolean> {
  try {
    const raw = parseToml(await readFile(path.join(codexHome(home), 'config.toml'), 'utf-8')) as Record<
      string,
      unknown
    >;
    const id = raw['model_provider'];
    if (typeof id !== 'string' || id === 'openai') return false;
    const providers = raw['model_providers'];
    if (!isPlainObject(providers)) return false;
    const entry = providers[id];
    if (!isPlainObject(entry)) return false;
    return Boolean(entry['experimental_bearer_token'] || entry['env_key']);
  } catch {
    return false;
  }
}

async function oauthConfigured(home?: string): Promise<boolean> {
  try {
    const raw = JSON.parse(
      await readFile(path.join(codexHome(home), 'auth.json'), 'utf-8'),
    ) as Record<string, unknown>;
    return 'tokens' in raw || 'OPENAI_API_KEY' in raw;
  } catch {
    return false;
  }
}

export async function codexAuthStateOf(home?: string): Promise<CodexAuthState> {
  if (await providerConfigured(home)) return 'provider';
  if (await oauthConfigured(home)) return 'oauth';
  if (process.env['OPENAI_API_KEY']) return 'env';
  return 'none';
}

export const CODEX_AUTH_PROBE: AuthProbeSurface = {
  harness: 'codex',
  loginCommand: 'codex login',
  async probe(ctx) {
    let state: CodexAuthState;
    try {
      state = await codexAuthStateOf(ctx.homedir);
    } catch {
      return { state: 'unknown' };
    }
    if (state === 'none')
      return {
        state: 'none',
        reason:
          'Run `codex` and sign in, or configure model_provider + model_providers.<id> with credentials in ~/.codex/config.toml.',
      };
    return { state: 'ok', detail: state, viaGateway: state === 'provider' };
  },

  // 官方路活检测：ChatGPT 登录态落盘判据（认证）；官方端点可达性探 auth.openai.com
  // 一枪（401/4xx 也算活着——端点应答即网络通）。
  async checkOfficial(ctx) {
    let reachable = false;
    try {
      const res = await fetch('https://auth.openai.com/.well-known/openid-configuration', {
        signal: AbortSignal.timeout(8000),
      });
      reachable = res.status < 500;
    } catch {
      reachable = false;
    }
    const authenticated = await oauthConfigured(ctx.homedir);
    return { reachable, authenticated };
  },

  // 网关路活检测：活配置指向的 provider 真发一枪——reachable = base_url 应答；
  // authenticated = 走 model_catalog_json 能列出模型（拉清单能成即认证通过）。
  async checkGateway(ctx) {
    try {
      const raw = parseToml(await readFile(path.join(codexHome(ctx.homedir), 'config.toml'), 'utf-8')) as Record<string, unknown>;
      const id = raw['model_provider'];
      if (typeof id !== 'string' || id === 'openai') return { reachable: false, authenticated: false };
      const providers = raw['model_providers'];
      const entry = isPlainObject(providers) && isPlainObject(providers[id]) ? providers[id] : null;
      const baseUrl = entry && typeof entry['base_url'] === 'string' ? entry['base_url'].replace(/\/+$/, '') : '';
      if (!baseUrl) return { reachable: false, authenticated: false };
      let reachable = false;
      try {
        const res = await fetch(baseUrl, { signal: AbortSignal.timeout(8000) });
        reachable = res.status < 500;
      } catch {
        reachable = false;
      }
      // 认证判据借 modelsOf（本地 catalog 或网关清单能列出来 = 链路通到凭据）
      let authenticated = false;
      try {
        const { modelsOf } = await import('./config.js');
        const r = await modelsOf({ values: raw, homedir: ctx.homedir });
        authenticated = r.models.length > 0;
      } catch {
        authenticated = false;
      }
      return { reachable, authenticated };
    } catch {
      return { reachable: false, authenticated: false };
    }
  },
};
