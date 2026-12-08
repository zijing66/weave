import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import type { Server } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDatabase } from '../db/db.js';
import { ProjectRepository } from '../repositories/projects.js';
import { writeAiKey } from '../daemon/ai-config.js';
import {
  STREAM_MEMO_TTL_MS,
  rememberStreamSupport,
  resetStreamMemory,
  streamMemoKey,
  streamSupported,
  windowMessages,
} from '../daemon/ai-routes.js';
import { setDaemonSettingsDb, writeDaemonSettings, type DaemonSettings } from '../daemon/settings.js';
import { createWeaveServer } from '../daemon/server.js';

/** AI 助手路由：未配置面 / 流式转发 / 供应商错误 / key 只写不回显。 */

const encoder = new TextEncoder();

/** 客户端用真实 fetch（stub 只换「daemon 调供应商」那一路，否则会把测试自己的请求也劫走）。 */
const realFetch = globalThis.fetch;

/** 假供应商：把给定 SSE 分片打成流式 Response。 */
function sseResponse(frames: string[], status = 200): Response {
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const frame of frames) controller.enqueue(encoder.encode(frame));
        controller.close();
      },
    }),
    { status, headers: { 'content-type': 'text/event-stream' } },
  );
}

const settingsBase = (): DaemonSettings =>
  ({
    terminal: { preset: 'auto', customCommand: '' },
    locale: 'zh-CN',
    hooks: { enabled: true },
  }) as DaemonSettings;

const withAi = (baseUrl: string, model: string): DaemonSettings => ({
  ...settingsBase(),
  ai: { baseUrl, model },
});

describe('daemon ai routes', () => {
  let db: DatabaseSync;
  let server: Server;
  let port: number;
  let dir: string;
  let keyPath: string;

  const url = (p: string): string => `http://127.0.0.1:${port}${p}`;
  const chat = (body: unknown): Promise<Response> =>
    realFetch(url('/ai/chat'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  beforeAll(async () => {
    // 会话文件域走 getAiConversationsDir()（读 WEAVE_DATA_DIR）：先隔离再开服务
    process.env.WEAVE_DATA_DIR = mkdtempSync(path.join(tmpdir(), 'weave-ai-conv-'));
    db = openDatabase(':memory:');
    setDaemonSettingsDb(db);
    dir = mkdtempSync(path.join(tmpdir(), 'weave-ai-srv-'));
    keyPath = path.join(dir, 'ai.json');
    const projects = new ProjectRepository(db);
    projects.register({ path: dir, name: 'test', token: 'ptoken', source: 'init' });
    server = createWeaveServer({ projects, port: 0, aiKeyPath: keyPath });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as { port: number }).port;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    resetStreamMemory(); // 流式能力记忆是模块级状态：用例间必须隔离
  });

  afterAll(() => {
    server.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(process.env.WEAVE_DATA_DIR!, { recursive: true, force: true });
    delete process.env.WEAVE_DATA_DIR;
  });

  it('未配置：status 报 false，chat 409', async () => {
    await writeDaemonSettings(settingsBase());
    writeAiKey(null, keyPath);

    const status = (await (await fetch(url('/ai/status'))).json()) as {
      configured: boolean;
      apiKeySet: boolean;
    };
    expect(status).toMatchObject({ configured: false, apiKeySet: false });

    const res = await chat({ messages: [{ role: 'user', content: 'hi' }] });
    expect(res.status).toBe(409);
  });

  it('配置齐：按 OpenAI 兼容协议流式转发增量帧', async () => {
    await writeDaemonSettings(withAi('https://llm.example/v1', 'test-model'));
    writeAiKey('sk-test-key', keyPath);

    const seen: Array<{ url: string; body: Record<string, unknown>; auth: string }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown, init: RequestInit) => {
        seen.push({
          url: String(input),
          body: JSON.parse(String(init.body)) as Record<string, unknown>,
          auth: String((init.headers as Record<string, string>)['authorization']),
        });
        return sseResponse([
          'data: {"choices":[{"delta":{"content":"你"}}]}\n\n',
          'data: {"choices":[{"delta":{"content":"好"}}]}\n\n',
          'data: [DONE]\n\n',
        ]);
      }),
    );

    const res = await chat({ messages: [{ role: 'user', content: 'hi' }] });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain('"delta":"你"');
    expect(text).toContain('"delta":"好"');
    expect(text).toContain('"done":true');

    expect(seen[0]!.url).toBe('https://llm.example/v1/chat/completions');
    expect(seen[0]!.auth).toBe('Bearer sk-test-key');
    expect(seen[0]!.body['model']).toBe('test-model');
    expect(seen[0]!.body['stream']).toBe(true);
    const messages = seen[0]!.body['messages'] as Array<{ role: string; content: string }>;
    expect(messages[0]!.role).toBe('system');
    expect(messages[0]!.content).toContain('weave');
    expect(messages[1]).toMatchObject({ role: 'user', content: 'hi' });
  });

  it('供应商报错：错误帧且不透 key', async () => {
    await writeDaemonSettings(withAi('https://llm.example/v1', 'test-model'));
    writeAiKey('sk-secret', keyPath);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{"error":"invalid api key"}', { status: 401 })),
    );

    const text = await (await chat({ messages: [{ role: 'user', content: 'hi' }] })).text();
    expect(text).toContain('upstream 401');
    expect(text).not.toContain('sk-secret');
  });

  it('流式被上游拒绝（如 LiteLLM 对 stream:true 报 500）→ 自动退一次非流式，整段当单帧发出', async () => {
    await writeDaemonSettings(withAi('https://llm.example/v1', 'test-model'));
    writeAiKey('sk-test-key', keyPath);

    const calls: Array<{ stream: unknown }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: unknown, init: RequestInit) => {
        const body = JSON.parse(String(init.body)) as { stream?: unknown };
        calls.push({ stream: body.stream });
        if (body.stream === true) {
          return new Response(
            JSON.stringify({
              error: { message: "'async for' requires an object with __aiter__ method, got ModelResponse" },
            }),
            { status: 500, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({ choices: [{ message: { content: '整段回答' } }] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }),
    );

    const text = await (await chat({ messages: [{ role: 'user', content: 'hi' }] })).text();
    expect(calls.map((c) => c.stream)).toEqual([true, false]); // 先流式、失败后退非流式
    expect(text).toContain('"delta":"整段回答"');
    expect(text).toContain('"done":true');
  });

  it('上游无视 stream:true 直接回整段 JSON → 也当单帧发出', async () => {
    await writeDaemonSettings(withAi('https://llm.example/v1', 'test-model'));
    writeAiKey('sk-test-key', keyPath);
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ choices: [{ message: { content: '非流式正文' } }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
      ),
    );

    const text = await (await chat({ messages: [{ role: 'user', content: 'hi' }] })).text();
    expect(text).toContain('"delta":"非流式正文"');
    expect(text).toContain('"done":true');
  });

  it('流式失败后短记忆生效：TTL 内第二轮只发非流式（省掉失败往返）', async () => {
    await writeDaemonSettings(withAi('https://llm.example/v1', 'test-model'));
    writeAiKey('sk-test-key', keyPath);

    const streams: unknown[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: unknown, init: RequestInit) => {
        const body = JSON.parse(String(init.body)) as { stream?: unknown };
        streams.push(body.stream);
        if (body.stream === true) return new Response('{"error":{"message":"boom"}}', { status: 500 });
        return new Response(JSON.stringify({ choices: [{ message: { content: '整段' } }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }),
    );

    const first = await (await chat({ messages: [{ role: 'user', content: 'one' }] })).text();
    expect(first).toContain('"delta":"整段"');
    const second = await (await chat({ messages: [{ role: 'user', content: 'two' }] })).text();
    expect(second).toContain('"delta":"整段"');

    // 第一轮：stream:true 失败 → stream:false 兜底；第二轮：记忆生效，直接 stream:false
    expect(streams).toEqual([true, false, false]);
  });

  it('流式可用时记忆为真：后续请求继续走流式', async () => {
    await writeDaemonSettings(withAi('https://llm.example/v1', 'test-model'));
    writeAiKey('sk-test-key', keyPath);

    const streams: unknown[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: unknown, init: RequestInit) => {
        streams.push((JSON.parse(String(init.body)) as { stream?: unknown }).stream);
        return sseResponse([
          'data: {"choices":[{"delta":{"content":"好"}}]}\n\n',
          'data: [DONE]\n\n',
        ]);
      }),
    );

    await chat({ messages: [{ role: 'user', content: 'one' }] });
    await chat({ messages: [{ role: 'user', content: 'two' }] });
    expect(streams).toEqual([true, true]);
  });

  it('记忆语义：无记忆/过期都先试流式，TTL 内按记忆走', () => {
    resetStreamMemory();
    const key = streamMemoKey('https://llm.example/v1', 'test-model');

    expect(streamSupported(key, 1_000)).toBe(true); // 无记忆 → 先试流式
    rememberStreamSupport(key, false, 1_000);
    expect(streamSupported(key, 2_000)).toBe(false); // TTL 内 → 不试
    expect(streamSupported(key, 1_000 + STREAM_MEMO_TTL_MS + 1)).toBe(true); // 过期 → 再试一次
    rememberStreamSupport(key, true, 5_000);
    expect(streamSupported(key, 6_000)).toBe(true); // 能用就继续用
  });

  it('/ai/models：服务端拉取模型列表（去重排序，用已存 key）', async () => {
    await writeDaemonSettings(withAi('https://llm.example/v1', 'test-model'));
    writeAiKey('sk-test-key', keyPath);

    const seen: Array<{ url: string; auth: string }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown, init: RequestInit) => {
        seen.push({
          url: String(input),
          auth: String((init.headers as Record<string, string>)['authorization']),
        });
        return new Response(
          JSON.stringify({ data: [{ id: 'b-model' }, { id: 'a-model' }, { id: 'a-model' }] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }),
    );

    const res = await realFetch(url('/ai/models'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ models: ['a-model', 'b-model'] }); // 去重 + 排序
    expect(seen[0]!.url).toBe('https://llm.example/v1/models');
    expect(seen[0]!.auth).toBe('Bearer sk-test-key');
  });

  it('/ai/models：上游 401 不能透传成我方 401（否则前端会当登录失效跳登录页）', async () => {
    await writeDaemonSettings(withAi('https://llm.example/v1', 'test-model'));
    writeAiKey('sk-secret', keyPath);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{"error":"invalid api key"}', { status: 401 })),
    );

    const res = await realFetch(url('/ai/models'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(502);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain('upstream 401');
    expect(JSON.stringify(body)).not.toContain('sk-secret');
  });

  it('/ai/models：未配置（地址或 key 缺）→ 409', async () => {
    await writeDaemonSettings(settingsBase());
    writeAiKey(null, keyPath);
    const res = await realFetch(url('/ai/models'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(409);
  });

  it('/ai/models：表单里刚填还没保存时，baseUrl/apiKey 可覆盖一次', async () => {
    await writeDaemonSettings(settingsBase());
    writeAiKey(null, keyPath); // 已存配置为空，全靠请求体

    const seen: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown, init: RequestInit) => {
        seen.push(String(input));
        expect((init.headers as Record<string, string>)['authorization']).toBe('Bearer sk-inline');
        return new Response(JSON.stringify({ data: [{ id: 'm-inline' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }),
    );

    const res = await realFetch(url('/ai/models'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ baseUrl: 'https://inline.example/v1', apiKey: 'sk-inline' }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ models: ['m-inline'] });
    expect(seen[0]).toBe('https://inline.example/v1/models');
  });

  it('messages 形状非法 → 400', async () => {
    // 自带配置：不然会被「未配置」的 409 先拦下（与用例顺序解耦）
    await writeDaemonSettings(withAi('https://llm.example/v1', 'test-model'));
    writeAiKey('sk-test-key', keyPath);
    const bad = await chat({ messages: [{ role: 'system', content: 'x' }] });
    expect(bad.status).toBe(400);
    const empty = await chat({ messages: [] });
    expect(empty.status).toBe(400);
  });

  it('PUT /settings 的 ai.apiKey：落文件、响应与 GET 回显（设置页掩码展示）', async () => {
    const put = await fetch(url('/settings'), {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ...settingsBase(),
        ai: { baseUrl: 'https://llm.example/v1', model: 'm1', apiKey: 'sk-put-test' },
      }),
    });
    expect(put.status).toBe(200);
    const putBody = (await put.json()) as { ai: Record<string, unknown> };
    expect(putBody.ai).toMatchObject({
      baseUrl: 'https://llm.example/v1',
      apiKey: 'sk-put-test',
      apiKeySet: true,
    });

    expect((JSON.parse(readFileSync(keyPath, 'utf8')) as { apiKey: string }).apiKey).toBe(
      'sk-put-test',
    );

    const get = (await (await fetch(url('/settings'))).json()) as {
      settings: { ai: Record<string, unknown> };
    };
    expect(get.settings.ai).toMatchObject({
      baseUrl: 'https://llm.example/v1',
      apiKey: 'sk-put-test',
      apiKeySet: true,
    });

    // 清空：apiKey=null → 文件删除，apiKeySet 回落 false
    const cleared = await fetch(url('/settings'), {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ...settingsBase(),
        ai: { baseUrl: 'https://llm.example/v1', model: 'm1', apiKey: null },
      }),
    });
    expect(((await cleared.json()) as { ai: { apiKeySet: boolean } }).ai.apiKeySet).toBe(false);
  });

  // --- 会话保持（文件域，不入库）：CRUD + 滑动窗口 + 写盘时序 + 摘要注入 ---

  it('会话 CRUD：新建/读取为空/列表/删除', async () => {
    const create = await realFetch(url('/ai/conversations'), { method: 'POST' });
    expect(create.status).toBe(200);
    const meta = (await create.json()) as { id: string; title: string };
    expect(meta.title).toBe('新对话');

    const full = (await (await realFetch(url(`/ai/conversations/${meta.id}`))).json()) as {
      meta: { id: string };
      summary: unknown;
      messages: unknown[];
    };
    expect(full.meta.id).toBe(meta.id);
    expect(full.summary).toBeNull();
    expect(full.messages).toEqual([]);

    const list = (await (await realFetch(url('/ai/conversations'))).json()) as {
      conversations: Array<{ id: string }>;
    };
    expect(list.conversations.some((c) => c.id === meta.id)).toBe(true);

    const del = await realFetch(url(`/ai/conversations/${meta.id}`), { method: 'DELETE' });
    expect(del.status).toBe(200);
    expect((await (await realFetch(url(`/ai/conversations/${meta.id}`))).status)).toBe(404);
  });

  it('chat 带 conversationId：user 先落、回答 done 前补落；标题取首条提问截断', async () => {
    await writeDaemonSettings(withAi('https://llm.example/v1', 'test-model'));
    writeAiKey('sk-test-key', keyPath);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        sseResponse([
          'data: {"choices":[{"delta":{"content":"回"}}]}\n\n',
          'data: {"choices":[{"delta":{"content":"答"}}]}\n\n',
          'data: [DONE]\n\n',
        ]),
      ),
    );

    const meta = (await (
      await realFetch(url('/ai/conversations'), { method: 'POST' })
    ).json()) as { id: string };
    const question = '这是一条用来起标题的提问';
    await chat({ messages: [{ role: 'user', content: question }], conversationId: meta.id });

    const full = (await (await realFetch(url(`/ai/conversations/${meta.id}`))).json()) as {
      meta: { title: string };
      messages: Array<{ role: string; content: string }>;
    };
    expect(full.messages.map((m) => `${m.role}:${m.content}`)).toEqual([
      `user:${question}`,
      'assistant:回答',
    ]);
    expect(full.meta.title).toBe(question.slice(0, 30));
  });

  it('滑动窗口：超预算从最旧一侧丢整轮，摘要前缀注入 + 后台压缩落盘', async () => {
    await writeDaemonSettings(withAi('https://llm.example/v1', 'test-model'));
    writeAiKey('sk-test-key', keyPath);
    const seenBodies: Array<{ stream: unknown; messages: Array<{ role: string; content: string }> }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: unknown, init: RequestInit) => {
        const body = JSON.parse(String(init.body)) as {
          stream?: unknown;
          messages: Array<{ role: string; content: string }>;
        };
        seenBodies.push({ stream: body.stream, messages: body.messages });
        // 流式建链即被拒 → 全部走非流式（也覆盖非流式出口的写盘）
        if (body.stream === true) return new Response('{"error":{"message":"no"}}', { status: 500 });
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: body.messages.at(-1)!.content.includes('压缩成一份要点摘要')
                    ? '压缩后摘要'
                    : '好',
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }),
    );

    const meta = (await (
      await realFetch(url('/ai/conversations'), { method: 'POST' })
    ).json()) as { id: string };
    // 每条 18k（≤单条 20k 上限）× 8 轮 ≈ 144k+回答 > 120k 预算 → 最旧几轮被截
    for (let i = 1; i <= 8; i++) {
      await chat({
        messages: [{ role: 'user', content: `旧问题${'x'.repeat(18_000)}第${i}轮` }],
        conversationId: meta.id,
      });
    }
    const full = (await (await realFetch(url(`/ai/conversations/${meta.id}`))).json()) as {
      messages: Array<{ role: string; content: string }>;
    };
    expect(full.messages).toHaveLength(16); // 全量存储，八对都在

    const last = seenBodies.at(-1)!;
    const nonSystem = last.messages.filter((m) => m.role !== 'system');
    expect(nonSystem[0]!.content).toContain('[早期对话摘要]'); // 摘要前缀注入
    // 非流式出口（压缩用）恰好一次，产物落盘成摘要行
    await vi.waitFor(async () => {
      const reloaded = (await (await realFetch(url(`/ai/conversations/${meta.id}`))).json()) as {
        summary: { text: string } | null;
      };
      expect(reloaded.summary?.text ?? null).toBe('压缩后摘要');
    });
  });

  it('conversationId 形状非法 → 按无状态直通处理（不 400、不落盘）', async () => {
    await writeDaemonSettings(withAi('https://llm.example/v1', 'test-model'));
    writeAiKey('sk-test-key', keyPath);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => sseResponse(['data: {"choices":[{"delta":{"content":"ok"}}]}\n\n', 'data: [DONE]\n\n'])),
    );
    const res = await chat({ messages: [{ role: 'user', content: 'hi' }], conversationId: '../evil' });
    expect(res.status).toBe(200);
  });
});
