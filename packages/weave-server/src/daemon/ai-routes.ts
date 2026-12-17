import type { IncomingMessage, ServerResponse } from 'node:http';
import { getDataRoot } from '../db/paths.js';
import { DEFAULT_AI_SETTINGS, readDaemonSettings } from './settings.js';
import { hasAiKey, readAiKey } from './ai-config.js';
import { buildSystemPrompt, findDocsDir } from './ai-context.js';
import {
  createConversation,
  deleteConversation,
  isConversationId,
  listConversations,
  loadConversation,
} from './ai-conversation-store.js';
import { readJson, sendJson } from './http.js';
import type { WeaveServerDeps } from './server.js';
import { aiConfigured, normalizeMessages } from './ai/messages.js';
import { fetchModels, streamChat } from './ai/chat.js';

export {
  normalizeMessages,
  windowMessages,
  aiConfigured,
  type ChatMessage,
} from './ai/messages.js';
export {
  STREAM_MEMO_TTL_MS,
  streamMemoKey,
  streamSupported,
  rememberStreamSupport,
  resetStreamMemory,
} from './ai/chat.js';

/**
 * `/ai/*` 路由——dashboard AI 助手的服务端半程（OpenAI 兼容协议，见 AI 设计拍板）。
 * 走服务端代理：API key 只落本机（`<dataRoot>/ai.json` 0600），不经浏览器；
 * 顺带免掉浏览器直连的 CORS/混合内容问题。门内路由（认证用户才能用）。
 */
export async function handleAiRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WeaveServerDeps,
  pathname: string,
): Promise<boolean> {
  if (pathname !== '/ai' && !pathname.startsWith('/ai/')) return false;

  const settings = await readDaemonSettings();
  const ai = settings.ai ?? DEFAULT_AI_SETTINGS;
  const keySet = hasAiKey(deps.aiKeyPath);

  if (pathname === '/ai/status' && req.method === 'GET') {
    sendJson(res, 200, {
      configured: aiConfigured(ai.baseUrl, ai.model, keySet),
      baseUrl: ai.baseUrl,
      model: ai.model,
      apiKeySet: keySet,
      // docs 命中与否：给 UI 一句「本次只注入了技能」的提示（只探目录，不读文件）。
      docsFound: findDocsDir(process.cwd()) !== null,
    });
    return true;
  }

  // 模型列表：设置页配置 url + key 后由服务端拉（GET {baseUrl}/models，OpenAI 兼容）。
  // 请求体可带 `baseUrl`/`apiKey` 覆盖——用户在表单里刚填还没保存时也能先拉一次；
  // 缺省用已存配置（key 从 ai.json 读，**不经浏览器回传**）。
  if (pathname === '/ai/models' && req.method === 'POST') {
    let body: { baseUrl?: unknown; apiKey?: unknown };
    try {
      body = (await readJson(req)) as { baseUrl?: unknown; apiKey?: unknown };
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' });
      return true;
    }
    const baseUrl =
      typeof body.baseUrl === 'string' && body.baseUrl.trim() !== '' ? body.baseUrl.trim() : ai.baseUrl;
    const apiKey =
      typeof body.apiKey === 'string' && body.apiKey !== ''
        ? body.apiKey
        : readAiKey(deps.aiKeyPath);
    if (baseUrl === '' || apiKey === null) {
      sendJson(res, 409, { error: 'AI assistant is not configured' });
      return true;
    }
    const result = await fetchModels(baseUrl, apiKey);
    if (!result.ok) {
      // 用 502 而不是透传上游状态：上游 401 不能当成我们的 401（前端会把 401 当登录失效跳登录页）
      sendJson(res, 502, { error: result.error });
      return true;
    }
    sendJson(res, 200, { models: result.models });
    return true;
  }

  // --- AI 助手会话保持（文件域，零 DB）：CRUD 四端点，见 ai-conversation-store.ts ---
  if (pathname === '/ai/conversations' && req.method === 'GET') {
    sendJson(res, 200, { conversations: listConversations() });
    return true;
  }
  if (pathname === '/ai/conversations' && req.method === 'POST') {
    sendJson(res, 200, createConversation());
    return true;
  }
  const convMatch = pathname.match(/^\/ai\/conversations\/([^/]+)$/);
  if (convMatch) {
    const id = decodeURIComponent(convMatch[1]!);
    if (req.method === 'GET') {
      const conversation = loadConversation(id);
      if (!conversation) {
        sendJson(res, 404, { error: 'Conversation not found' });
        return true;
      }
      sendJson(res, 200, conversation);
      return true;
    }
    if (req.method === 'DELETE') {
      sendJson(res, 200, { ok: deleteConversation(id) });
      return true;
    }
  }

  if (pathname === '/ai/chat' && req.method === 'POST') {
    const apiKey = readAiKey(deps.aiKeyPath);
    if (!aiConfigured(ai.baseUrl, ai.model, keySet) || apiKey === null) {
      sendJson(res, 409, { error: 'AI assistant is not configured' });
      return true;
    }
    let body: { messages?: unknown; conversationId?: unknown };
    try {
      body = (await readJson(req)) as { messages?: unknown; conversationId?: unknown };
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' });
      return true;
    }
    const messages = normalizeMessages(body.messages);
    if (!messages) {
      sendJson(res, 400, { error: 'Invalid messages' });
      return true;
    }
    // 会话保持：带 conversationId = 服务端写盘（user 先落、回答 done 前补落）；
    // 不带 = 无状态直通（兼容旧客户端）。id 形状不对按无状态处理（不 400——旧前端从不带它）。
    const conversationId =
      typeof body.conversationId === 'string' && isConversationId(body.conversationId)
        ? body.conversationId
        : null;

    const context = buildSystemPrompt({
      dataRoot: deps.libraries?.dataRoot ?? getDataRoot(),
    });
    await streamChat({
      req,
      res,
      baseUrl: ai.baseUrl,
      model: ai.model,
      apiKey,
      messages,
      system: context.prompt,
      conversationId,
    });
    return true;
  }

  sendJson(res, 404, { error: 'Not found' });
  return true;
}
