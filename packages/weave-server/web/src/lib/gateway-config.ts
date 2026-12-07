import type { Harness } from '@weavecode/core/harness';

/**
 * 网关配置的值合并（纯函数，零 IO）：读现档值 → 按 harness 键形合并
 * baseUrl/key/model 三参 → 返回整份新值。写盘（putConfigValues）归调用方——
 * OnboardingCard 与 Config 面引导卡（ConfigOnboarding）共用同一份合并语义。
 */

export interface GatewayInput {
  baseUrl: string;
  authToken: string;
  /** 模型名（可空；claude → env.ANTHROPIC_MODEL，agy → gateway.defaultModel）。 */
  model?: string;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function envOf(values: Record<string, unknown>): Record<string, unknown> {
  return { ...(isPlainObject(values['env']) ? (values['env'] as Record<string, unknown>) : {}) };
}

/** codex 自定义 provider 的条目 id（与既有 id 冲突时覆盖同条）。 */
export const CODEX_GATEWAY_PROVIDER_ID = 'weave-gateway';

export function applyGatewayConfig(
  harness: Harness,
  view: Record<string, unknown>,
  input: GatewayInput,
): Record<string, unknown> {
  const values: Record<string, unknown> = { ...view };
  if (harness === 'antigravity') {
    // 落点 = config.json（global 档）顶层 gateway 键（cc-switch 同一落点）。
    // settings.json 的 env 块 agy 不读（实测死数据）；生成路由的
    // GOOGLE_GEMINI_BASE_URL / GEMINI_API_KEY 由 daemon spawn 时从 gateway 键
    // 注入进程 env（gateway-env.ts），不落任何文件。settings 侧只保
    // modelProvider=gemini（customModels 由用户在配置面自管）。
    const gw: Record<string, unknown> = {
      ...(isPlainObject(values['gateway']) ? (values['gateway'] as Record<string, unknown>) : {}),
    };
    if (input.baseUrl) gw['url'] = input.baseUrl;
    if (input.authToken) gw['apiKey'] = input.authToken;
    if (input.model) gw['defaultModel'] = input.model;
    gw['enabled'] = true;
    if (!gw['wireProtocol']) gw['wireProtocol'] = 'genai';
    values.gateway = gw;
    values.modelProvider = 'gemini';
    return values;
  }
  if (harness === 'codex') {
    if (!input.baseUrl) return values;
    const providers = {
      ...(isPlainObject(values['model_providers']) ? (values['model_providers'] as Record<string, unknown>) : {}),
    };
    providers[CODEX_GATEWAY_PROVIDER_ID] = {
      name: 'weave gateway',
      base_url: input.baseUrl,
      wire_api: 'responses',
      requires_openai_auth: false,
      ...(input.authToken ? { experimental_bearer_token: input.authToken } : {}),
    };
    values.model_providers = providers;
    values.model_provider = CODEX_GATEWAY_PROVIDER_ID;
    return values;
  }
  // claude：env 三键（与 OnboardingCard 步骤三同形）。
  const env = envOf(values);
  if (input.baseUrl) env.ANTHROPIC_BASE_URL = input.baseUrl;
  if (input.authToken) env.ANTHROPIC_AUTH_TOKEN = input.authToken;
  if (input.model) env.ANTHROPIC_MODEL = input.model;
  values.env = env;
  return values;
}
