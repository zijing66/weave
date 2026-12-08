import { API_BASE } from './api';

/**
 * AI 助手的客户端半程：状态探询 + 流式对话。
 *
 * 流式走 `fetch` + `body.getReader()` 手工解析 SSE 帧（`EventSource` 只支持 GET，
 * 这里要 POST 带会话历史），所以**全站只有这一处**流式解析——别处要流式请复用它。
 * 帧形与 daemon 侧（`daemon/ai-routes.ts`）成对：`{delta}` / `{done}` / `{error}`。
 */

export interface AiStatus {
  configured: boolean;
  baseUrl: string;
  model: string;
  apiKeySet: boolean;
  /** docs 是否命中（false = 只注入了技能，UI 给一句提示）。 */
  docsFound: boolean;
}

export interface AiChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

/** AI 助手会话（服务端文件域保持，跨设备接续）。 */
export interface AiConversationMeta {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
}

export interface AiConversationMessage {
  seq: number;
  role: string;
  content: string;
  at: string;
}

export interface AiConversationFull {
  meta: AiConversationMeta;
  messages: AiConversationMessage[];
}

export async function listAiConversations(): Promise<{ conversations: AiConversationMeta[] }> {
  const res = await fetch(`${API_BASE}/ai/conversations`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()) as { conversations: AiConversationMeta[] };
}

export async function createAiConversation(): Promise<AiConversationMeta> {
  const res = await fetch(`${API_BASE}/ai/conversations`, { method: 'POST' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()) as AiConversationMeta;
}

export async function getAiConversation(id: string): Promise<AiConversationFull> {
  const res = await fetch(`${API_BASE}/ai/conversations/${encodeURIComponent(id)}`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()) as AiConversationFull;
}

export async function deleteAiConversation(id: string): Promise<void> {
  const res = await fetch(`${API_BASE}/ai/conversations/${encodeURIComponent(id)}`, { method: 'DELETE' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
}

export async function aiStatus(): Promise<AiStatus> {
  const res = await fetch(`${API_BASE}/ai/status`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()) as AiStatus;
}

/**
 * 拉取供应商模型列表（服务端代理 `POST /ai/models`）——设置页在「地址 + key」里
 * 配好后由服务端向 `GET {baseUrl}/models` 取；`baseUrl`/`apiKey` 缺省用已存配置
 * （表单里刚填还没保存时可显式传入，覆盖一次）。
 */
export async function fetchAiModels(args?: {
  baseUrl?: string;
  apiKey?: string;
}): Promise<{ models: string[] }> {
  const res = await fetch(`${API_BASE}/ai/models`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(args ?? {}),
  });
  if (!res.ok) {
    const body = await res.text();
    let message = body;
    try {
      const parsed = JSON.parse(body) as { error?: unknown };
      if (typeof parsed.error === 'string' && parsed.error) message = parsed.error;
    } catch {
      // 非 JSON 错误体：用原文
    }
    throw new Error(message || `HTTP ${res.status}`);
  }
  return (await res.json()) as { models: string[] };
}

/**
 * 发一轮对话并把增量交给 `onDelta`；返回即本轮结束（`{done}` 帧或流自然结束）。
 * `conversationId` 给了 = 服务端把本轮 user/assistant 双侧落库（会话保持）；
 * `signal` 用于「停止生成」（前端 AbortController）；错误帧与 HTTP 错误都 throw。
 */
export async function streamChat(
  messages: readonly AiChatMessage[],
  handlers: { onDelta: (text: string) => void; signal?: AbortSignal; conversationId?: string },
): Promise<void> {
  const res = await fetch(`${API_BASE}/ai/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      messages,
      ...(handlers.conversationId ? { conversationId: handlers.conversationId } : {}),
    }),
    ...(handlers.signal ? { signal: handlers.signal } : {}),
  });
  if (!res.ok || !res.body) {
    const detail = await res.text().catch(() => '');
    throw new Error(detail || `HTTP ${res.status}`);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let newline: number;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (!payload) continue;
      let frame: { delta?: unknown; done?: unknown; error?: unknown };
      try {
        frame = JSON.parse(payload) as typeof frame;
      } catch {
        continue; // 半行/坏行：留在缓冲里等下一块（拼接由上面的 line 切分兜住）
      }
      if (typeof frame.error === 'string' && frame.error !== '') throw new Error(frame.error);
      if (typeof frame.delta === 'string') handlers.onDelta(frame.delta);
      if (frame.done === true) return;
    }
  }
}
