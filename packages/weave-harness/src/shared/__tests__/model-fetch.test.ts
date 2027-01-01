import { describe, expect, it, vi } from 'vitest';
import { buildModelsUrlCandidates, fetchGatewayModels, parseFetchedModels } from '../model-fetch.js';

describe('模型列表 URL 候选（对齐 cc-switch）', () => {
  it('普通地址 / 版本段 / 已知兼容后缀 / modelsUrl 覆写 / Google 原生', () => {
    expect(buildModelsUrlCandidates({ baseUrl: 'https://gw.example' })).toEqual([
      'https://gw.example/v1/models',
    ]);
    expect(buildModelsUrlCandidates({ baseUrl: 'https://gw.example/v1/' })).toEqual([
      'https://gw.example/v1/models',
    ]);
    expect(buildModelsUrlCandidates({ baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4' })).toEqual([
      'https://open.bigmodel.cn/api/coding/paas/v4/models',
      'https://open.bigmodel.cn/api/coding/paas/v4/v1/models',
    ]);
    expect(buildModelsUrlCandidates({ baseUrl: 'https://x.example/anthropic' })).toEqual([
      'https://x.example/anthropic/v1/models',
      'https://x.example/v1/models',
      'https://x.example/models',
    ]);
    expect(
      buildModelsUrlCandidates({
        baseUrl: 'https://gw.example/anthropic',
        modelsUrl: 'https://custom.example/list',
      }),
    ).toEqual(['https://custom.example/list']);
    expect(
      buildModelsUrlCandidates({ baseUrl: 'https://generativelanguage.googleapis.com/v1', apiFormat: 'google-generative-ai' }),
    ).toEqual(['https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000']);
  });
});

describe('模型列表响应解析（data[] 与 models[] 双形，过滤非对话模型）', () => {
  it('data[]：保留 name/display_name/created_at，滤掉图片/视频/向量模型', () => {
    const models = parseFetchedModels({
      data: [
        { id: 'chat-b', name: 'Chat B' },
        { id: 'img-a', supported_endpoint_types: ['image-generation', 'openai'] },
        { id: 'claude-x', display_name: 'Claude X', created_at: '2026-01-01' },
      ],
      models: 'shape-that-used-to-break-deserialize',
    });
    expect(models).toEqual([
      { id: 'chat-b', name: 'Chat B' },
      { id: 'claude-x', name: 'Claude X', createdAt: '2026-01-01' },
    ]);
    expect(parseFetchedModels({ data: [{ id: 'img-a', supported_endpoint_types: ['image-generation'] }] }, true)).toEqual([
      { id: 'img-a' },
    ]);
  });

  it('models[]：slug/id/name(models/ 前缀) 三种 id，displayName 作展示名，按 id 排序', () => {
    const models = parseFetchedModels({
      models: [
        { name: 'models/gemini-z', displayName: 'Gemini Z' },
        { id: 'plain-id', name: 'Plain' },
        { slug: 'slug-id', display_name: 'Slug' },
      ],
    });
    expect(models).toEqual([
      { id: 'gemini-z', name: 'Gemini Z' },
      { id: 'plain-id', name: 'Plain' },
      { id: 'slug-id', name: 'Slug' },
    ]);
  });
});

describe('fetchGatewayModels（cc-switch 同口径）', () => {
  it('404/405 继续尝试下一候选；401 立即带脱敏错误返回', async () => {
    const urls: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      urls.push(url);
      if (url.endsWith('/v1/models')) return { ok: false, status: 404, text: async () => 'nf' };
      return { ok: true, json: async () => ({ data: [{ id: 'm1' }] }) };
    });
    try {
      const models = await fetchGatewayModels({ baseUrl: 'https://gw.example/step_plan', apiKey: 'k' });
      expect(urls).toEqual([
        'https://gw.example/step_plan/v1/models',
        'https://gw.example/v1/models',
        'https://gw.example/models',
      ]);
      expect(models).toEqual([{ id: 'm1' }]);
    } finally {
      vi.unstubAllGlobals();
    }

    vi.stubGlobal('fetch', async () => ({ ok: false, status: 401, text: async () => 'bad key secret-token' }));
    try {
      await expect(fetchGatewayModels({ baseUrl: 'https://gw.example', apiKey: 'secret-token' })).rejects.toThrow(
        'HTTP 401: bad key ***',
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('鉴权头按协议分流（Anthropic x-api-key + version / OpenAI Bearer / Google x-goog-api-key）', async () => {
    const seen: Array<Record<string, string>> = [];
    vi.stubGlobal('fetch', async (_url: string, init: { headers: Record<string, string> }) => {
      seen.push(init.headers);
      return { ok: true, json: async () => ({ data: [] }) };
    });
    try {
      await fetchGatewayModels({
        baseUrl: 'https://a.example',
        apiKey: 'k',
        apiFormat: 'anthropic-messages',
        limit: 1000,
      });
      await fetchGatewayModels({
        baseUrl: 'https://o.example',
        apiKey: 'k',
        apiFormat: 'anthropic-messages',
        authScheme: 'bearer',
      });
      await fetchGatewayModels({ baseUrl: 'https://g.example', apiKey: 'k', apiFormat: 'google-generative-ai' });
      expect(seen[0]['x-api-key']).toBe('k');
      expect(seen[0]['anthropic-version']).toBe('2023-06-01');
      expect(seen[1]['authorization']).toBe('Bearer k');
      expect(seen[2]['x-goog-api-key']).toBe('k');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
