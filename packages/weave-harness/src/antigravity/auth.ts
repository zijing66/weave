import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import type { AuthProbeSurface } from '../driver.js';
import { agyHome, agySharedConfigDir } from './home.js';

/**
 * agy 的认证态探测（第 4 阶段，2026-12-05 ACP 活体定案）：认证是 `session/new`
 * 的硬前置——未认证报 `-32000 Authentication required`，认证后正常开。轻判据
 * 四层（从轻到重，全部零 spawn 或一次 cmdkey）：
 *  L1 共享面 `config.json` 的 `gateway.enabled` = 网关已配（cc-switch 同一落点，
 *     weave 引导流写这里；spawn 注入 GOOGLE_GEMINI_BASE_URL/GEMINI_API_KEY）；
 *  L2 `settings.json` 的 `modelProvider == 'gemini'` 且 `customModels` 非空
 *     = 网关已配（`GEMINI_API_KEY` env + customModels，够起会话）；
 *  L3 env `GEMINI_API_KEY` 已设 = key 认证；
 *  L4 Windows 凭据管理器有 `com.google.antigravity/agy` 条目 = OAuth 登录
 *     （官方 keyring 落点，`cmdkey /list` 一次子进程；POSIX 恒未探——agy OAuth
 *     在 Linux/macOS 落 libsecret/Keychain，v1 不实现，如实 unknown）。
 * 全部不命中 = 未认证。**不真跑 ACP 探针**（8s 子进程，探测不能这个价）。
 * 探不到/异常 = unknown（不猜未认证——与 liveness「未知优于误判」同纪律）。
 */
export type AgyAuthState = 'gateway' | 'api-key' | 'oauth' | 'none' | 'unknown';

/** 共享配置面 config.json 的 gateway 键（`<home>/.gemini/config/config.json`）。 */
async function sharedGatewayEnabled(home?: string): Promise<boolean> {
  try {
    const base = home ?? process.env.AGY_SHARED_HOME ?? os.homedir();
    const raw = JSON.parse(
      await readFile(path.join(base, '.gemini', 'config', 'config.json'), 'utf-8'),
    ) as Record<string, unknown>;
    const gw = raw['gateway'];
    if (gw === null || typeof gw !== 'object' || Array.isArray(gw)) return false;
    const rec = gw as Record<string, unknown>;
    return (
      rec['enabled'] === true &&
      typeof rec['url'] === 'string' &&
      rec['url'] !== '' &&
      typeof rec['apiKey'] === 'string' &&
      rec['apiKey'] !== ''
    );
  } catch {
    return false;
  }
}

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
  if (await sharedGatewayEnabled(home)) return 'gateway';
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
    return { state: 'ok', detail: state, viaGateway: state === 'gateway' };
  },

  // 官方路活检测：Google OAuth 端点应答一枪（可达性）；官方认证 = 凭据管理器
  // OAuth 条目（win32；POSIX 探不到如实 false）。
  async checkOfficial() {
    let reachable = false;
    try {
      const res = await fetch('https://oauth2.googleapis.com/.well-known/openid-configuration', {
        signal: AbortSignal.timeout(8000),
      });
      reachable = res.status < 500;
    } catch {
      reachable = false;
    }
    const oauth = await cmdkeyHasAgyEntry();
    return { reachable, authenticated: oauth === true };
  },

  // 网关路活检测：活配置 gateway 真发 generateContent 一枪（连通），HTTP 2xx =
  // 认证通过（key 有效、能真跑模型——比拉清单更强，agy 的清单接口本就不通用）。
  async checkGateway(ctx) {
    try {
      const gwRaw = JSON.parse(
        await readFile(path.join(agySharedConfigDir(ctx.homedir), 'config.json'), 'utf-8'),
      ) as Record<string, unknown>;
      const gw = isPlain(gwRaw['gateway']) ? (gwRaw['gateway'] as Record<string, unknown>) : {};
      const url = typeof gw['url'] === 'string' ? gw['url'].replace(/\/$/, '') : '';
      const key = typeof gw['apiKey'] === 'string' ? gw['apiKey'] : '';
      const block = isPlain(gwRaw['models']) ? (gwRaw['models'] as Record<string, unknown>) : {};
      // 模型名：models.defaultModelId 优先，legacy gateway.defaultModel、settings customModels 兜底
      let model =
        typeof block['defaultModelId'] === 'string'
          ? block['defaultModelId']
          : typeof gw['defaultModel'] === 'string'
            ? gw['defaultModel']
            : '';
      if (!model) {
        try {
          const settings = JSON.parse(
            await readFile(path.join(agyHome(ctx.homedir), 'settings.json'), 'utf-8'),
          ) as Record<string, unknown>;
          const custom = isPlain(settings['customModels']) ? settings['customModels'] : {};
          const first = Object.values(custom)[0];
          if (isPlain(first) && typeof first['modelName'] === 'string') model = first['modelName'];
        } catch {
          // 没有可用模型 = 网关探测做不了
        }
      }
      if (!url || !key || !model) return { reachable: false, authenticated: false };
      const root = url.replace(/\/v1(beta)?$/, '');
      const wire = gw['wireProtocol'] === 'openai' ? 'openai' : 'genai';
      const headers: Record<string, string> = { 'Content-Type': 'application/json', 'x-goog-api-key': key };
      if (wire === 'openai') headers['Authorization'] = `Bearer ${key}`;
      const customHeaders = isPlain(gw['customHeaders']) ? gw['customHeaders'] : {};
      for (const [k, v] of Object.entries(customHeaders)) if (typeof v === 'string') headers[k] = v;
      const res =
        wire === 'openai'
          ? await fetch(`${root}/v1/chat/completions`, {
              method: 'POST',
              headers,
              signal: AbortSignal.timeout(30_000),
              body: JSON.stringify({ model, max_tokens: 8, messages: [{ role: 'user', content: 'reply: ok' }] }),
            })
          : await fetch(`${root}/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
              method: 'POST',
              headers,
              signal: AbortSignal.timeout(30_000),
              body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'reply: ok' }] }] }),
            });
      return { reachable: res.status < 500, authenticated: res.ok };
    } catch {
      return { reachable: false, authenticated: false };
    }
  },
};

function isPlain(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
