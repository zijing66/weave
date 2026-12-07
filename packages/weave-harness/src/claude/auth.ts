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
};
