import { useCallback, useEffect, useRef, useState } from 'react';
import { Bot, History, Plus, Send, Square, Trash2, X } from 'lucide-react';
import {
  createAiConversation,
  deleteAiConversation,
  getAiConversation,
  listAiConversations,
  streamChat,
  type AiChatMessage,
  type AiConversationMeta,
} from '@/lib/ai';
import { errorText } from '@/lib/action-feedback';
import { useToast } from '@/components/Toast';
import { useBackPop } from '@/lib/back-pop';
import { useT } from '@/i18n/I18nProvider';
import { AssistantMarkdown } from '@/components/ui/assistant-markdown';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { Tooltip } from '@/components/ui/tooltip';
import { Overlay } from '@/components/ui/overlay';

export function AiChatPanel({ open, onClose, docsFound }: { open: boolean; onClose: () => void; docsFound: boolean }) {
  const t = useT();
  const { show } = useToast();
  const [messages, setMessages] = useState<AiChatMessage[]>([]);
  const [input, setInput] = useState('');
  const [streaming, setStreaming] = useState('');
  const [busy, setBusy] = useState(false);
  // 会话保持：当前会话 id（服务端文件域，跨设备接续）；列表与删除确认。
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [conversations, setConversations] = useState<AiConversationMeta[]>([]);
  const [convMenuOpen, setConvMenuOpen] = useState(false);
  const [deleteConfirm, setDeleteConfirm] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const listRef = useRef<HTMLDivElement>(null);

  // 会话恢复：localStorage 记上次会话 id，命中则拉全量恢复；不命中新建。
  // 首次打开面板那一拍才拉（组件常驻，不抢挂载时的请求窗）。
  useEffect(() => {
    if (!open || conversationId !== null) return;
    let cancelled = false;
    void (async () => {
      try {
        const remembered = localStorage.getItem('weave:ai-conv');
        if (remembered) {
          const full = await getAiConversation(remembered);
          if (cancelled) return;
          setConversationId(full.meta.id);
          setMessages(
            full.messages
              .filter((m) => m.role === 'user' || m.role === 'assistant')
              .map((m) => ({ role: m.role as AiChatMessage['role'], content: m.content })),
          );
          return;
        }
      } catch {
        // 记录的会话没了（他端删除/服务端换数据目录）：落新建
      }
      try {
        const created = await createAiConversation();
        if (cancelled) return;
        setConversationId(created.id);
        localStorage.setItem('weave:ai-conv', created.id);
      } catch {
        // 服务端不可用：无会话态照旧可用（chat 不带 id 走无状态直通）
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, conversationId]);

  // 新内容自动贴底
  useEffect(() => {
    const list = listRef.current;
    if (list) list.scrollTop = list.scrollHeight;
  }, [messages, streaming, open]);

  const send = useCallback(async (): Promise<void> => {
    const text = input.trim();
    if (text === '' || busy) return;
    const history: AiChatMessage[] = [...messages, { role: 'user', content: text }];
    setMessages(history);
    setInput('');
    setStreaming('');
    setBusy(true);
    const controller = new AbortController();
    abortRef.current = controller;
    let answer = '';
    try {
      await streamChat(history, {
        signal: controller.signal,
        conversationId: conversationId ?? undefined,
        onDelta: (delta) => {
          answer += delta;
          setStreaming(answer);
        },
      });
      // 空回答也给个明确交代：否则气泡是空的、看着像还在加载
      setMessages([
        ...history,
        { role: 'assistant', content: answer !== '' ? answer : t('ai.emptyAnswer') },
      ]);
      setStreaming('');
    } catch (e) {
      setStreaming('');
      if ((e as { name?: string }).name === 'AbortError') {
        // 停止生成：已生成的部分留档，不丢
        if (answer !== '') setMessages([...history, { role: 'assistant', content: answer }]);
      } else {
        show('error', t('ai.failed', { error: errorText(e) }));
      }
    } finally {
      abortRef.current = null;
      setBusy(false);
    }
  }, [busy, conversationId, input, messages, show, t]);

  // 切会话：拉全量恢复 messages；顺手刷新列表（updatedAt 变了排序会动）。
  const switchConversation = useCallback(async (id: string): Promise<void> => {
    setConvMenuOpen(false);
    if (id === conversationId) return;
    try {
      const full = await getAiConversation(id);
      setConversationId(full.meta.id);
      localStorage.setItem('weave:ai-conv', full.meta.id);
      setMessages(
        full.messages
          .filter((m) => m.role === 'user' || m.role === 'assistant')
          .map((m) => ({ role: m.role as AiChatMessage['role'], content: m.content })),
      );
    } catch {
      show('error', t('ai.failed', { error: 'HTTP' }));
    }
  }, [conversationId, show, t]);

  const newConversation = useCallback(async (): Promise<void> => {
    setConvMenuOpen(false);
    try {
      const created = await createAiConversation();
      setConversationId(created.id);
      localStorage.setItem('weave:ai-conv', created.id);
      setMessages([]);
    } catch {
      show('error', t('ai.failed', { error: 'HTTP' }));
    }
  }, [show, t]);

  const removeConversation = useCallback(async (): Promise<void> => {
    if (!conversationId) return;
    setDeleteConfirm(false);
    try {
      await deleteAiConversation(conversationId);
      localStorage.removeItem('weave:ai-conv');
      setConversationId(null);
      setMessages([]);
      listAiConversations()
        .then((r) => setConversations(r.conversations))
        .catch(() => {});
    } catch {
      show('error', t('ai.failed', { error: 'HTTP' }));
    }
  }, [conversationId, show, t]);

  // 菜单展开那一拍拉列表（不常驻订阅——低频入口，拉一次够用）
  useEffect(() => {
    if (!convMenuOpen) return;
    listAiConversations()
      .then((r) => setConversations(r.conversations))
      .catch(() => {});
  }, [convMenuOpen]);

  // 移动端返回键/侧滑 = 收起助手弹窗
  useBackPop(open, () => {
    onClose();
    return true;
  });

  return (
    <>
      <Overlay
        open={open}
        onClose={onClose}
        dismissible={false}
        backdrop={false}
        zIndex={55}
        containerClassName="bottom-16 left-4 right-4 z-[55] flex justify-end"
        className="contents"
      >
        {/* max-h-[70%] 不用 70dvh：根 zoom 下视口单位被二次放大（见 index.css #root 注） */}
        <div className="flex h-[520px] max-h-[70%] w-[380px] max-w-full flex-col overflow-hidden rounded-2xl border border-edge/[0.08] bg-neutral-900 shadow-mac">
          <header className="h-11 shrink-0 flex items-center gap-2 border-b border-edge/[0.06] px-4 frosted">
            <Bot className="h-4 w-4 text-violet-400" />
            <span className="text-sm font-semibold text-neutral-200">{t('ai.title')}</span>
            <Tooltip label={t('ai.conversations')} side="top" className="ml-auto">
              <button
                type="button"
                onClick={() => setConvMenuOpen((v) => !v)}
                className="rounded p-1 text-neutral-500 hover:bg-neutral-800 hover:text-neutral-200"
              >
                <History className="h-4 w-4" />
              </button>
            </Tooltip>
            <Tooltip label={t('ai.newChat')} side="top">
              <button
                type="button"
                onClick={() => void newConversation()}
                className="rounded p-1 text-neutral-500 hover:bg-neutral-800 hover:text-neutral-200"
              >
                <Plus className="h-4 w-4" />
              </button>
            </Tooltip>
            <Tooltip label={t('ai.deleteChat')} side="top">
              <button
                type="button"
                disabled={conversationId === null}
                onClick={() => setDeleteConfirm(true)}
                className="rounded p-1 text-neutral-500 hover:bg-neutral-800 hover:text-neutral-200 disabled:opacity-40"
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </Tooltip>
            <Tooltip label={t('ai.close')} side="top">
              <button
                type="button"
                onClick={onClose}
                className="rounded p-1 text-neutral-500 hover:bg-neutral-800 hover:text-neutral-200"
              >
                <X className="h-4 w-4" />
              </button>
            </Tooltip>
          </header>
          {convMenuOpen && (
            <div className="max-h-56 shrink-0 overflow-y-auto border-b border-edge/[0.06] bg-neutral-950/60">
              {conversations.length === 0 && (
                <p className="px-4 py-2 text-11 text-neutral-600">{t('ai.noConversations')}</p>
              )}
              {conversations.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  onClick={() => void switchConversation(c.id)}
                  className={`block w-full truncate px-4 py-1.5 text-left text-xs transition-colors hover:bg-neutral-800 ${
                    c.id === conversationId ? 'text-violet-300' : 'text-neutral-400'
                  }`}
                >
                  {c.title}
                </button>
              ))}
            </div>
          )}

          <div ref={listRef} className="min-h-0 flex-1 space-y-2 overflow-y-auto p-3">
            {messages.length === 0 && streaming === '' && (
              <div className="text-11 leading-relaxed text-neutral-500">
                {t('ai.empty')}
                <div className="mt-1 text-neutral-600">
                  {t('ai.intro')}
                  {docsFound ? '' : t('ai.docsMissing')}
                </div>
              </div>
            )}
            {messages.map((message, index) => (
              <div
                key={index}
                className={message.role === 'user' ? 'flex justify-end' : 'flex justify-start'}
              >
                {message.role === 'user' ? (
                  <div className="max-w-[85%] whitespace-pre-wrap break-words rounded-lg bg-blue-600/25 px-2.5 py-1.5 text-xs text-blue-50">
                    {message.content}
                  </div>
                ) : (
                  <div className="max-w-[92%] break-words rounded-lg bg-neutral-800/70 px-2.5 py-1.5 text-xs text-neutral-200">
                    <AssistantMarkdown text={message.content} />
                  </div>
                )}
              </div>
            ))}
            {busy && streaming === '' && (
              <div className="flex justify-start">
                <div className="animate-pulse rounded-lg bg-neutral-800/70 px-2.5 py-1.5 text-xs text-neutral-400">
                  {t('ai.thinking')}
                </div>
              </div>
            )}
            {streaming !== '' && (
              <div className="flex justify-start">
                <div className="max-w-[92%] break-words rounded-lg bg-neutral-800/70 px-2.5 py-1.5 text-xs text-neutral-200">
                  <AssistantMarkdown text={streaming} />
                </div>
              </div>
            )}
          </div>

          <form
            className="shrink-0 flex items-end gap-2 border-t border-edge/[0.06] p-2"
            onSubmit={(e) => {
              e.preventDefault();
              void send();
            }}
          >
            <textarea
              value={input}
              rows={2}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  void send();
                }
              }}
              placeholder={t('ai.placeholder')}
              className="min-h-0 flex-1 resize-none rounded-lg border border-neutral-800 bg-neutral-950 px-2.5 py-1.5 text-xs text-neutral-200 placeholder:text-neutral-600 focus:border-neutral-600 focus:outline-none"
            />
            {busy ? (
              <Tooltip label={t('ai.stop')} side="top">
                <button
                  type="button"
                  onClick={() => abortRef.current?.abort()}
                  className="grid h-8 w-8 shrink-0 place-items-center rounded-lg bg-neutral-800 text-neutral-300 hover:bg-neutral-700"
                >
                  <Square className="h-3.5 w-3.5" />
                </button>
              </Tooltip>
            ) : (
              <Tooltip label={t('ai.send')} side="top">
                <button
                  type="submit"
                  disabled={input.trim() === ''}
                  className="grid h-8 w-8 shrink-0 place-items-center rounded-lg bg-blue-600 text-white hover:bg-blue-500 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <Send className="h-3.5 w-3.5" />
                </button>
              </Tooltip>
            )}
          </form>
        </div>
      </Overlay>
      {deleteConfirm && (
        <ConfirmDialog
          open
          title={t('ai.deleteChat')}
          message={t('ai.deleteChatConfirm')}
          confirmLabel={t('ai.deleteChat')}
          onConfirm={() => void removeConversation()}
          onClose={() => setDeleteConfirm(false)}
        />
      )}
    </>
  );
}
