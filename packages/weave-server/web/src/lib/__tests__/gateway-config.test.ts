import { describe, it, expect } from 'vitest';
import { applyGatewayConfig, CODEX_GATEWAY_PROVIDER_ID } from '../gateway-config';

/** 网关合并纯函数：三 harness × 有/无既有 env。 */

describe('applyGatewayConfig · claude', () => {
  it('空档：env 三键齐写', () => {
    expect(
      applyGatewayConfig('claude', {}, { baseUrl: 'https://gw', authToken: 'tk', model: 'm1' }),
    ).toEqual({
      env: { ANTHROPIC_BASE_URL: 'https://gw', ANTHROPIC_AUTH_TOKEN: 'tk', ANTHROPIC_MODEL: 'm1' },
    });
  });

  it('既有 env 键原样保留，只合并三键', () => {
    const out = applyGatewayConfig(
      'claude',
      { env: { WEAVE_ENABLED: '1', ANTHROPIC_AUTH_TOKEN: 'old' }, model: 'x' },
      { baseUrl: 'https://gw', authToken: 'new' },
    );
    expect(out).toEqual({
      model: 'x',
      env: { WEAVE_ENABLED: '1', ANTHROPIC_AUTH_TOKEN: 'new', ANTHROPIC_BASE_URL: 'https://gw' },
    });
  });
});

describe('applyGatewayConfig · antigravity', () => {
  it('带模型：env 两键 + customModels + modelProvider', () => {
    const out = applyGatewayConfig(
      'antigravity',
      {},
      { baseUrl: 'https://gw.example.com', authToken: 'k', model: 'gemini-x' },
    );
    expect(out).toEqual({
      env: { GOOGLE_GEMINI_BASE_URL: 'https://gw.example.com', GEMINI_API_KEY: 'k' },
      customModels: {
        'gemini-x': {
          modelName: 'gemini-x',
          url: 'gemini-api://gw.example.com/models/gemini-x',
          displayName: 'gemini-x (gateway)',
        },
      },
      modelProvider: 'gemini',
    });
  });

  it('既有 customModels 并存不覆盖他条', () => {
    const out = applyGatewayConfig(
      'antigravity',
      { customModels: { other: { modelName: 'other' } } },
      { baseUrl: 'https://gw', authToken: 'k' },
    );
    expect((out.customModels as Record<string, unknown>)['other']).toEqual({ modelName: 'other' });
  });
});

describe('applyGatewayConfig · codex', () => {
  it('写 model_provider + model_providers.<weave-gateway>，缺 key 不给凭据键', () => {
    const out = applyGatewayConfig('codex', {}, { baseUrl: 'https://gw', authToken: '' });
    expect(out.model_provider).toBe(CODEX_GATEWAY_PROVIDER_ID);
    expect(out.model_providers).toEqual({
      [CODEX_GATEWAY_PROVIDER_ID]: {
        name: 'weave gateway',
        base_url: 'https://gw',
        wire_api: 'responses',
        requires_openai_auth: false,
      },
    });
  });

  it('既有 providers 并存；model_provider 已是自定义时也改指 weave-gateway', () => {
    const out = applyGatewayConfig(
      'codex',
      { model_provider: 'custom', model_providers: { custom: { name: 'x' } } },
      { baseUrl: 'https://gw2', authToken: 'tk' },
    );
    const providers = out.model_providers as Record<string, unknown>;
    expect(providers['custom']).toEqual({ name: 'x' });
    expect(providers[CODEX_GATEWAY_PROVIDER_ID]).toEqual({
      name: 'weave gateway',
      base_url: 'https://gw2',
      wire_api: 'responses',
      requires_openai_auth: false,
      experimental_bearer_token: 'tk',
    });
  });

  it('缺 baseUrl 原样返回（同引用）', () => {
    const view = { model_provider: 'openai' };
    expect(applyGatewayConfig('codex', view, { baseUrl: '', authToken: 'k' })).toStrictEqual(view);
  });
});
