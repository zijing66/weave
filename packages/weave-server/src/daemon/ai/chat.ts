import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  appendMessage,
  loadConversation,
  saveSummary,
} from '../ai-conversation-store.js';
import { windowMessages, type ChatMessage } from './messages.js';

/** 单次生成上限（含流式全程）：长回答也要跑得完，2 分钟。 */
const AI_TIMEOUT_MS = 120_000;
/** 拉模型列表的连接超时（设置页动作，短平快）。 */
const MODELS_TIMEOUT_MS = 15_000;
/** 模型列表上限（有的网关会返回几百条，UI 侧够用即可）。 */
const MAX_MODELS = 500;
/**
 * 发给模型的近期消息字符预算（summary-buffer 压缩，同 LangChain
 * ConversationSummaryBufferMemory / Claude Code /compact 一族）：超预算的最旧
 * 若干轮**在构建请求时同步压缩**成摘要（随会话持久化、只压一次），payload =
 * 摘要前缀 + 预算内近期轮。会话文件永远存全量；没有任何内容被「丢」。
 */
const MAX_PROMPT_CHARS = 120_000;

/** 供应商响应里取正文（流式在 delta、非流式在 message）。 */
interface ChatCompletionPayload {
  choices?: Array<{ delta?: { content?: unknown }; message?: { content?: unknown } }>;
}

function completionText(payload: unknown): string | null {
  const choices = (payload as ChatCompletionPayload | null)?.choices;
  const first = choices?.[0];
  const content = first?.delta?.content ?? first?.message?.content;
  return typeof content === 'string' && content !== '' ? content : null;
}

/**
 * 流式能力记忆（短期，进程内）：网关/模型能不能吃 `stream:true`，试过一次就记住——
 * 记「不行」的这段时间里直接走非流式，省掉每次白等一个失败往返（LiteLLM 这类网关
 * 每次都甩 500）。**TTL 到期自动忘掉、再试一次流式** = 周期性试探；一旦试通就持续
 * 走流式。刻意不落库：daemon 重启即忘，正好顺带重探，且不留过期状态要维护。
 */
export const STREAM_MEMO_TTL_MS = 24 * 60 * 60 * 1000;
const streamMemo = new Map<string, { streaming: boolean; checkedAt: number }>();

/** 记忆键：网关地址 + 模型（同一网关不同模型的流式支持可以不同）。 */
export function streamMemoKey(url: string, model: string): string {
  return `${url}#${model}`;
}

/** 该键现在是否值得先试流式：无记忆 / 记忆过期 / 记忆说能用 → true。 */
export function streamSupported(key: string, now: number = Date.now()): boolean {
  const memo = streamMemo.get(key);
  if (!memo) return true;
  if (now - memo.checkedAt > STREAM_MEMO_TTL_MS) return true;
  return memo.streaming;
}

/** 记一次探测结果（能力变化时打一行日志，便于排查）。 */
export function rememberStreamSupport(
  key: string,
  streaming: boolean,
  now: number = Date.now(),
): void {
  const previous = streamMemo.get(key);
  if (previous !== undefined && previous.streaming !== streaming) {
    console.log(
      `[weave] ai gateway ${streaming ? 'supports' : 'rejects'} streaming: ${key}`,
    );
  }
  streamMemo.set(key, { streaming, checkedAt: now });
}

/** 清空记忆（测试隔离用）。 */
export function resetStreamMemory(): void {
  streamMemo.clear();
}

/** 供应商 `/models` 列表（OpenAI 兼容形状 `{ data: [{ id }] }`）。 */
export async function fetchModels(
  baseUrl: string,
  apiKey: string,
): Promise<{ ok: true; models: string[] } | { ok: false; error: string }> {
  try {
    const res = await fetch(`${baseUrl.replace(/\/+$/, '')}/models`, {
      headers: { authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(MODELS_TIMEOUT_MS),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      return {
        ok: false,
        error: `upstream ${res.status}${detail ? `: ${detail.slice(0, 200)}` : ''}`,
      };
    }
    const payload = (await res.json().catch(() => null)) as {
      data?: Array<{ id?: unknown }>;
    } | null;
    const models = [
      ...new Set(
        (payload?.data ?? [])
          .map((item) => item?.id)
          .filter((id): id is string => typeof id === 'string' && id !== ''),
      ),
    ].sort();
    if (models.length === 0) return { ok: false, error: 'upstream returned no models' };
    return { ok: true, models: models.slice(0, MAX_MODELS) };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

export interface ChatCompletionArgs {
  baseUrl: string;
  apiKey: string;
  model: string;
  messages: Array<{ role: string; content: string }>;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export type ChatCompletionResult =
  | { ok: true; content: string; usage?: Record<string, unknown> }
  | { ok: false; error: string; code: 'timeout' | 'upstream' | 'empty' | 'network' };

function clipError(text: string): string {
  return text.length > 300 ? `${text.slice(0, 297)}...` : text;
}

export async function chatCompletion(args: ChatCompletionArgs): Promise<ChatCompletionResult> {
  const controller = new AbortController();
  let timedOut = false;
  const timeoutMs = args.timeoutMs ?? AI_TIMEOUT_MS;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const external = args.signal;
  const onAbort = (): void => controller.abort();
  if (external) {
    if (external.aborted) controller.abort();
    else external.addEventListener('abort', onAbort, { once: true });
  }
  try {
    const res = await fetch(`${args.baseUrl.replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${args.apiKey}` },
      body: JSON.stringify({ model: args.model, stream: false, messages: args.messages }),
      signal: controller.signal,
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      return {
        ok: false,
        code: 'upstream',
        error: clipError(`upstream ${res.status}${detail ? `: ${detail}` : ''}`),
      };
    }
    const payload = await res.json().catch(() => null);
    const content = completionText(payload);
    if (content === null) {
      return { ok: false, code: 'empty', error: 'upstream returned no content' };
    }
    const usage = (payload as { usage?: unknown } | null)?.usage;
    return typeof usage === 'object' && usage !== null && !Array.isArray(usage)
      ? { ok: true, content, usage: usage as Record<string, unknown> }
      : { ok: true, content };
  } catch (e) {
    if (timedOut) return { ok: false, code: 'timeout', error: 'request timed out' };
    return {
      ok: false,
      code: 'network',
      error: clipError(e instanceof Error ? e.message : String(e)),
    };
  } finally {
    clearTimeout(timer);
    external?.removeEventListener('abort', onAbort);
  }
}

/**
 * 非流式补一次（`stream:false`）：有的网关对 `stream:true` 直接报错
 * （实测 LiteLLM 会甩 `'async for' requires … got ModelResponse` 的 500），
 * 退一次整段返回，体验退化为「一次性」，但可用。
 */
async function completeOnce(args: {
  url: string;
  apiKey: string;
  model: string;
  messages: Array<{ role: string; content: string }>;
  signal: AbortSignal;
}): Promise<{ ok: true; content: string } | { ok: false; error: string }> {
  const baseUrl = args.url.replace(/\/chat\/completions$/, '');
  const result = await chatCompletion({
    baseUrl,
    apiKey: args.apiKey,
    model: args.model,
    messages: args.messages,
    signal: args.signal,
  });
  return result.ok ? { ok: true, content: result.content } : { ok: false, error: result.error };
}

/** 调供应商并把增量转发成自家帧：`{delta}` … `{done:true}` / `{error}`。 */
export async function streamChat(args: {
  req: IncomingMessage;
  res: ServerResponse;
  baseUrl: string;
  model: string;
  apiKey: string;
  messages: ChatMessage[];
  system: string;
  /** 会话保持：非 null = 本轮写进 JSONL（user 先落、回答 done 前补落）+ 滑动窗口 + 后台压缩。 */
  conversationId: string | null;
}): Promise<void> {
  const { req, res, baseUrl, model, apiKey, system, conversationId } = args;
  const url = `${baseUrl.replace(/\/+$/, '')}/chat/completions`;

  // 会话写盘：本轮 user 消息先落（回答失败也已落，重发即续），再取全量历史做窗口。
  let history: ChatMessage[] = args.messages;
  if (conversationId) {
    const last = args.messages.at(-1);
    if (last) appendMessage(conversationId, last.role, last.content);
    const loaded = loadConversation(conversationId);
    if (loaded) {
      history = loaded.messages
        .filter((m) => m.role === 'user' || m.role === 'assistant')
        .map((m) => ({ role: m.role as ChatMessage['role'], content: m.content }));
    }
  }

  // summary-buffer 压缩：超预算的最旧若干轮在构建请求时**同步**压成摘要（无裸奔
  // 期、无内容丢失）；已持久化摘要覆盖到的部分跳过不重压。payload = 摘要前缀 +
  // 预算内近期轮完整保留。压缩失败降级 = 只注入旧摘要，当前轮照答（下次再试）。
  const [cutCount, windowed] = windowMessages(history);
  let summaryPrefix: string | null = null;
  if (conversationId) {
    const conversation = loadConversation(conversationId);
    const summary = conversation?.summary ?? null;
    if (summary && summary.seq > 0) summaryPrefix = summary.text;
    if (cutCount > 0) {
      const cutSeq = conversation?.messages[cutCount - 1]?.seq ?? 0;
      const alreadyCovered = summary !== null && summary.seq >= cutSeq;
      if (!alreadyCovered) {
        const compressed = await compressSummary({
          baseUrl,
          model,
          apiKey,
          cutText: history
            .slice(0, cutCount)
            .map((m) => `${m.role}: ${m.content}`)
            .join('\n\n'),
          previousSummary: summary?.text ?? null,
        });
        if (compressed !== null) {
          summaryPrefix = compressed;
          saveSummary(conversationId, cutSeq, compressed);
        }
      }
    }
  }
  const historyForModel: ChatMessage[] = summaryPrefix
    ? [{ role: 'user', content: `[早期对话摘要]\n${summaryPrefix}` }, ...windowed]
    : windowed;

  const payloadMessages = [{ role: 'system', content: system }, ...historyForModel];
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), AI_TIMEOUT_MS);
  // 客户端断开 → 一并中止上游（花的是机主的钱，不能白烧）。
  req.on('close', () => controller.abort());

  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  let finished = false;
  // 会话保持：回答全文在此累积（各出口经 emitDelta 统一过账），done 前一次落盘；
  // 错误帧不计入（user 已落盘，重发即续）。
  let answer = '';
  const emitDelta = (text: string): void => {
    answer += text;
    frame({ delta: text });
  };
  const settleAnswer = (): void => {
    if (conversationId && answer !== '') appendMessage(conversationId, 'assistant', answer);
  };
  const frame = (payload: unknown): void => {
    if (finished) return;
    try {
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
    } catch {
      // 客户端已断开：写失败无所谓，别把整轮炸掉
    }
  };
  const finish = (): void => {
    if (finished) return;
    finished = true;
    settleAnswer();
    try {
      res.write('data: {"done":true}\n\n');
      res.end();
    } catch {
      // 同上
    }
  };

  const memoKey = streamMemoKey(url, model);
  const upstreamArgs = { url, apiKey, model, messages: payloadMessages, signal: controller.signal };

  try {
    if (!streamSupported(memoKey)) {
      // 短期记忆：这个网关/模型吃不下流式 → 直接整段，省掉每次白试的失败往返。
      const direct = await completeOnce(upstreamArgs);
      if (direct.ok) emitDelta(direct.content);
      else frame({ error: direct.error });
      return;
    }

    const upstream = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ model, stream: true, messages: payloadMessages }),
      signal: controller.signal,
    });

    if (!upstream.ok || !upstream.body) {
      const detail = await upstream.text().catch(() => '');
      const retry = await completeOnce(upstreamArgs);
      if (retry.ok) {
        rememberStreamSupport(memoKey, false); // 记：流式不行，TTL 内直接走非流式
        emitDelta(retry.content);
      } else {
        frame({ error: `upstream ${upstream.status}${detail ? `: ${detail.slice(0, 300)}` : ''}` });
      }
      return;
    }

    // 网关忽略 stream:true、直接回整段 JSON（content-type 不是 SSE）→ 同样记「不支持流式」。
    if (!(upstream.headers.get('content-type') ?? '').includes('text/event-stream')) {
      const content = completionText(await upstream.json().catch(() => null));
      rememberStreamSupport(memoKey, false);
      if (content === null) frame({ error: 'upstream returned no content' });
      else emitDelta(content);
      return;
    }

    rememberStreamSupport(memoKey, true); // 流式通道建起来了 → 记住这条路能用
    const reader = upstream.body.getReader();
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
        if (payload === '[DONE]') return; // done 帧由 finish() 统一发
        try {
          const delta = completionText(JSON.parse(payload));
          if (delta !== null) emitDelta(delta);
        } catch {
          // 坏行忽略（供应商偶发非 JSON 行不该中断整条回答）
        }
      }
    }
  } catch (e) {
    frame({ error: e instanceof Error ? e.message : String(e) });
  } finally {
    clearTimeout(timer);
    finish();
  }
}

/**
 * 压缩一次：被截前缀（+旧摘要）总结成新摘要正文。旧摘要一并喂进，摘要随截取
 * 范围单调增长。返回 null = 压缩失败（降级：只注入旧摘要照答，下次超窗再试）。
 */
async function compressSummary(args: {
  baseUrl: string;
  model: string;
  apiKey: string;
  cutText: string;
  previousSummary: string | null;
}): Promise<string | null> {
  try {
    const prompt = [
      '把以下对话片段压缩成一份要点摘要（保留：用户目标与关键决定、给出的结论/命令/路径、未完成事项）。',
      '直接输出摘要正文，不要开场白。',
      args.previousSummary ? `\n[已有更早的摘要（与下面片段拼接总结）]\n${args.previousSummary}` : '',
      `\n[对话片段]\n${args.cutText}`,
    ].join('');
    const result = await completeOnce({
      url: `${args.baseUrl.replace(/\/+$/, '')}/chat/completions`,
      apiKey: args.apiKey,
      model: args.model,
      messages: [{ role: 'user', content: prompt.slice(0, MAX_PROMPT_CHARS) }],
      signal: AbortSignal.timeout(AI_TIMEOUT_MS),
    });
    return result.ok && result.content.trim() !== '' ? result.content.trim() : null;
  } catch {
    return null; // 压缩失败降级：不拦对话，下次超窗重试
  }
}
