/** 会话条数与单条长度上限：防误用把整个仓库塞进请求。 */
const MAX_MESSAGES = 200;
const MAX_MESSAGE_CHARS = 20_000;
/**
 * 发给模型的近期消息字符预算（summary-buffer 压缩，同 LangChain
 * ConversationSummaryBufferMemory / Claude Code /compact 一族）：超预算的最旧
 * 若干轮**在构建请求时同步压缩**成摘要（随会话持久化、只压一次），payload =
 * 摘要前缀 + 预算内近期轮。会话文件永远存全量；没有任何内容被「丢」。
 */
const MAX_PROMPT_CHARS = 120_000;

export interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

/** 请求体校验：只收 user/assistant 文本消息，条数与长度双限。 */
export function normalizeMessages(raw: unknown): ChatMessage[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_MESSAGES) return null;
  const out: ChatMessage[] = [];
  for (const item of raw) {
    const message = item as { role?: unknown; content?: unknown };
    if (message?.role !== 'user' && message?.role !== 'assistant') return null;
    const content = message.content;
    if (typeof content !== 'string' || content === '' || content.length > MAX_MESSAGE_CHARS) {
      return null;
    }
    out.push({ role: message.role, content });
  }
  return out;
}

/**
 * 摘要切分点：总长超预算时从最旧一侧找整轮边界（user+assistant 成对；奇数头
 * 单条也算一轮——旧数据可能删过），留下预算内的近期轮。返回 [切分条数, 近期轮]；
 * 切分点之前的部分交压缩（已有摘要覆盖则跳过），不丢。
 */
export function windowMessages(
  messages: readonly ChatMessage[],
  budget: number = MAX_PROMPT_CHARS,
): [number, ChatMessage[]] {
  let total = messages.reduce((sum, m) => sum + m.content.length, 0);
  if (total <= budget) return [0, [...messages]];
  let start = 0;
  while (start < messages.length && total > budget) {
    const step = messages[start]?.role === 'user' && start + 1 < messages.length ? 2 : 1;
    for (let i = start; i < Math.min(start + step, messages.length); i++) {
      total -= messages[i]!.content.length;
    }
    start += step;
  }
  return [start, messages.slice(start)];
}

/** 配置齐（地址 + 模型 + key）= 助手可用；dashboard 的按钮可见性也用它。 */
export function aiConfigured(baseUrl: string, model: string, keySet: boolean): boolean {
  return baseUrl !== '' && model !== '' && keySet;
}
