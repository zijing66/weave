import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { AuthProbeSurface } from '../driver.js';

/**
 * claude 认证态探测（轻判据，照 antigravity/auth.ts 范式：零 spawn、
 * 探不到 = unknown 不猜、全部不命中才判 none）：
 *  L1 网关：settings.json 的 env.ANTHROPIC_BASE_URL + (ANTHROPIC_AUTH_TOKEN ∨
 *     ANTHROPIC_API_KEY) 都在 = 网关已配；
 *  L2 官方 OAuth：~/.claude/.credentials.json 含 claudeAiOauth 键（官方登录
 *     落点；旧版本走系统 keyring，v1 只探文件形态）；
 *  L3 env 兜底：进程环境 ANTHROPIC_AUTH_TOKEN / ANTHROPIC_API_KEY。
 */

type ClaudeAuthState = 'gateway' | 'oauth' | 'env' | 'none' | 'unknown';

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

async function gatewayConfigured(home: string): Promise<boolean> {
  try {
    const raw = JSON.parse(
      await readFile(path.join(home, '.claude', 'settings.json'), 'utf-8'),
    ) as Record<string, unknown>;
    const env = raw['env'];
    if (!isPlainObject(env)) return false;
    const base = typeof env['ANTHROPIC_BASE_URL'] === 'string' && env['ANTHROPIC_BASE_URL'];
    const token =
      (typeof env['ANTHROPIC_AUTH_TOKEN'] === 'string' && env['ANTHROPIC_AUTH_TOKEN']) ||
      (typeof env['ANTHROPIC_API_KEY'] === 'string' && env['ANTHROPIC_API_KEY']);
    return Boolean(base && token);
  } catch {
    return false;
  }
}

async function oauthConfigured(home: string): Promise<boolean> {
  try {
    const raw = JSON.parse(
      await readFile(path.join(home, '.claude', '.credentials.json'), 'utf-8'),
    ) as Record<string, unknown>;
    return 'claudeAiOauth' in raw;
  } catch {
    return false;
  }
}

export async function claudeAuthStateOf(home: string): Promise<ClaudeAuthState> {
  if (await gatewayConfigured(home)) return 'gateway';
  if (await oauthConfigured(home)) return 'oauth';
  if (process.env['ANTHROPIC_AUTH_TOKEN'] || process.env['ANTHROPIC_API_KEY']) return 'env';
  return 'none';
}

export const CLAUDE_AUTH_PROBE: AuthProbeSurface = {
  harness: 'claude',
  async probe(ctx) {
    let state: ClaudeAuthState;
    try {
      state = await claudeAuthStateOf(ctx.homedir);
    } catch {
      return { state: 'unknown' };
    }
    if (state === 'none')
      return {
        state: 'none',
        reason:
          'Run `claude` and sign in, or set env.ANTHROPIC_BASE_URL + ANTHROPIC_AUTH_TOKEN in ~/.claude/settings.json.',
      };
    return { state: 'ok', detail: state, viaGateway: state === 'gateway' };
  },

  // 官方路活检测：api.anthropic.com 真发一枪（可达性）；官方凭据 = OAuth 落盘或 env。
  async checkOfficial(ctx) {
    let reachable = false;
    try {
      const res = await fetch('https://api.anthropic.com/v1/models?limit=1', {
        headers: { 'anthropic-version': '2023-06-01' },
        signal: AbortSignal.timeout(8000),
      });
      // 401 也算「官方可达」——端点活着，只是没带凭据
      reachable = res.status < 500 || res.status === 429;
    } catch {
      reachable = false;
    }
    const authenticated = (await oauthConfigured(ctx.homedir)) || Boolean(process.env['ANTHROPIC_AUTH_TOKEN'] || process.env['ANTHROPIC_API_KEY']);
    return { reachable, authenticated };
  },

  // 网关路活检测：活配置的 baseUrl+凭据真发 /v1/models——能列出模型 = 连通且认证通过。
  async checkGateway(ctx) {
    try {
      const raw = JSON.parse(await readFile(path.join(ctx.homedir, '.claude', 'settings.json'), 'utf-8')) as Record<string, unknown>;
      const env = isPlainObject(raw['env']) ? raw['env'] : {};
      const baseUrl = typeof env['ANTHROPIC_BASE_URL'] === 'string' ? env['ANTHROPIC_BASE_URL'].replace(/\/+$/, '').replace(/\/v1$/, '') : '';
      const token =
        (typeof env['ANTHROPIC_AUTH_TOKEN'] === 'string' && env['ANTHROPIC_AUTH_TOKEN']) ||
        (typeof env['ANTHROPIC_API_KEY'] === 'string' && env['ANTHROPIC_API_KEY']) ||
        '';
      if (!baseUrl || !token) return { reachable: false, authenticated: false };
      const headers: Record<string, string> = { 'anthropic-version': '2023-06-01' };
      if (typeof env['ANTHROPIC_API_KEY'] === 'string' && env['ANTHROPIC_API_KEY']) headers['x-api-key'] = env['ANTHROPIC_API_KEY'];
      else headers['authorization'] = `Bearer ${token}`;
      const res = await fetch(`${baseUrl}/v1/models?limit=1`, {
        headers,
        signal: AbortSignal.timeout(8000),
      });
      return { reachable: res.status < 500, authenticated: res.ok };
    } catch {
      return { reachable: false, authenticated: false };
    }
  },
};
