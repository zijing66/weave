import type { Harness } from '@weavecode/core/harness';

/**
 * 网关配置的值合并（纯函数，零 IO）：读现档值 → 按 harness 键形合并
 * baseUrl/key/model 三参 → 返回整份新值。写盘（putConfigValues）归调用方——
 * OnboardingCard 与 Config 面引导卡（ConfigOnboarding）共用同一份合并语义。
 */

export interface GatewayInput {
  baseUrl: string;
  authToken: string;
  /** 模型名（可空；claude → env.ANTHROPIC_MODEL，agy → customModels 键）。 */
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
    const env = envOf(values);
    if (input.baseUrl) env.GOOGLE_GEMINI_BASE_URL = input.baseUrl;
    if (input.authToken) env.GEMINI_API_KEY = input.authToken;
    values.env = env;
    if (input.model) {
      const custom = {
        ...(isPlainObject(values['customModels']) ? (values['customModels'] as Record<string, unknown>) : {}),
      };
      const host = input.baseUrl.replace(/^https?:\/\//, '');
      custom[input.model] = {
        modelName: input.model,
        url: `gemini-api://${host}/models/${input.model}`,
        displayName: `${input.model} (gateway)`,
      };
      values.customModels = custom;
      values.modelProvider = 'gemini';
    }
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
