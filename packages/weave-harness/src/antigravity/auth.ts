import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { AuthProbeSurface } from '../driver.js';
import { agyHome } from './home.js';

/**
 * agy 的认证态探测（第 4 阶段，2026-12-05 ACP 活体定案）：认证是 `session/new`
 * 的硬前置——未认证报 `-32000 Authentication required`，认证后正常开。轻判据
 * 三层（从轻到重，全部零 spawn 或一次 cmdkey）：
 *  L1 `settings.json` 的 `modelProvider == 'gemini'` 且 `customModels` 非空
 *     = 网关已配（`GEMINI_API_KEY` env + customModels，够起会话）；
 *  L2 env `GEMINI_API_KEY` 已设 = key 认证；
 *  L3 Windows 凭据管理器有 `com.google.antigravity/agy` 条目 = OAuth 登录
 *     （官方 keyring 落点，`cmdkey /list` 一次子进程；POSIX 恒未探——agy OAuth
 *     在 Linux/macOS 落 libsecret/Keychain，v1 不实现，如实 unknown）。
 * 全部不命中 = 未认证。**不真跑 ACP 探针**（8s 子进程，探测不能这个价）。
 * 探不到/异常 = unknown（不猜未认证——与 liveness「未知优于误判」同纪律）。
 */
export type AgyAuthState = 'gateway' | 'api-key' | 'oauth' | 'none' | 'unknown';

async function gatewayConfigured(home?: string): Promise<boolean> {
  try {
    const raw = JSON.parse(await readFile(path.join(agyHome(home), 'settings.json'), 'utf-8')) as Record<
      string,
      unknown
    >;
    const custom = raw['customModels'];
    return raw['modelProvider'] === 'gemini' && custom !== null && typeof custom === 'object';
  } catch {
    return false;
  }
}

function cmdkeyHasAgyEntry(): Promise<boolean | null> {
  if (process.platform !== 'win32') return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile('cmdkey', ['/list'], { windowsHide: true, timeout: 5000 }, (err, stdout) => {
      if (err) return resolve(null);
      resolve(stdout.includes('com.google.antigravity/agy'));
    });
  });
}

export async function agyAuthStateOf(home?: string): Promise<AgyAuthState> {
  if (await gatewayConfigured(home)) return 'gateway';
  if (process.env['GEMINI_API_KEY']) return 'api-key';
  const oauth = await cmdkeyHasAgyEntry();
  if (oauth === null) return 'unknown';
  return oauth ? 'oauth' : 'none';
}

export const ANTIGRAVITY_AUTH_PROBE: AuthProbeSurface = {
  harness: 'antigravity',
  async probe(ctx) {
    const state = await agyAuthStateOf(ctx.homedir);
    if (state === 'unknown') return { state: 'unknown' };
    if (state === 'none')
      return {
        state: 'none',
        reason: 'Run `agy` and pick a login method (Google OAuth / API key / ADC), or configure a gateway in settings.json.',
      };
    return { state: 'ok', detail: state };
  },
};
