import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Bot, MessagesSquare, Send, Sparkles, Square, Trash2, X } from 'lucide-react';
import { aiStatus, streamChat, type AiChatMessage, type AiStatus } from '@/lib/ai';
import { errorText } from '@/lib/action-feedback';
import { useToast } from '@/components/Toast';
import { registerInvalidator } from '@/lib/sse';
import { useConvScreenOpen } from '@/lib/conv-screen';
import { useBackPop } from '@/lib/back-pop';
import { useT } from '@/i18n/I18nProvider';
import { AssistantMarkdown } from '@/components/ui/assistant-markdown';
import { Tooltip } from '@/components/ui/tooltip';
import { DanmakuWallPanel } from '@/components/share/DanmakuWallPanel';

/**
 * 右下角 AI 助手浮层：**配置齐（地址 + 模型 + key）才出现按钮**，点开是与 weave
 * 资料对话的流式弹窗。系统上下文（功能文档 + 内置技能）由服务端注入，前端只发
 * 会话历史——密钥与资料都不经浏览器。
 *
 * 反馈口径：失败走 toast（不静默）；发送中按钮变「停止」（AbortController）——
 * 这是长动作而非一次性动作，故不用 useActionFeedback 的三态。
 */
export function AiAssistant() {
  const t = useT();
  const { show } = useToast();
  const convScreen = useConvScreenOpen();
  const [status, setStatus] = useState<AiStatus | null>(null);
  // fabOpen = 浮球展开组（AI 助手 / 弹幕记录两枚子按钮）；open = AI 面板本体
  const [fabOpen, setFabOpen] = useState(false);
  const [wallOpen, setWallOpen] = useState(false);
  const [open, setOpen] = useState(false);
  const [messages, setMessages] = useState<AiChatMessage[]>([]);
  const [input, setInput] = useState('');
  const [streaming, setStreaming] = useState('');
  const [busy, setBusy] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const refreshStatus = useCallback(() => {
    aiStatus()
      .then(setStatus)
      .catch(() => {
        // 探不到状态（daemon 未起）→ 不显示按钮，不打扰
      });
  }, []);

  useEffect(() => {
    refreshStatus();
  }, [refreshStatus]);
  // 设置保存后重探（服务端推 invalidate('settings') 帧）
  useEffect(() => registerInvalidator('settings', refreshStatus), [refreshStatus]);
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
  }, [busy, input, messages, show, t]);

  // 移动端返回键/侧滑 = 收起助手弹窗（必须在下面的条件 return 之前——Rules of Hooks）
  useBackPop(open, () => {
    setOpen(false);
    return true;
  });

  if (status?.configured !== true) return null;
  // `<lg` 的整屏对话把右下角占满：浮球与它那块弹窗都退场（会话历史留在内存，回来照旧）
  if (convScreen) return null;

  return (
    <>
      {/* 定位挂在外层：Tooltip 的 wrapper 是参与文档流的 inline-flex，
          直接包 fixed 按钮会在 #root 尾部多出一个空行 box（页面多一条滚动条） */}
      <span
        className="group fixed bottom-4 right-4 z-50 flex flex-col items-center gap-2"
        onMouseLeave={() => setFabOpen(false)}
      >
        {/* 展开组：两枚子按钮**常挂载**，开合走 opacity/scale/translate 过渡
            （收纳/展开都有动画）；组外失焦自动收（菜单只有展开态可点）。 */}
        <div
          className={`flex flex-col items-center gap-2 transition-all duration-300 ease-out ${
            fabOpen ? 'translate-y-0 opacity-100' : 'pointer-events-none translate-y-2 opacity-0'
          }`}
          aria-hidden={!fabOpen}
        >
          <Tooltip label={t('share.danmakuWall')} side="top" align="end">
            <button
              type="button"
              tabIndex={fabOpen ? 0 : -1}
              onClick={() => {
                setWallOpen(true);
                setFabOpen(false);
              }}
              className="grid h-9 w-9 place-items-center rounded-full border border-edge/[0.08] bg-neutral-900/90 text-sky-300 shadow-mac backdrop-blur transition-colors hover:bg-neutral-800"
            >
              <MessagesSquare className="h-4 w-4" />
            </button>
          </Tooltip>
          <Tooltip label={t('ai.title')} side="top" align="end">
            <button
              type="button"
              tabIndex={fabOpen ? 0 : -1}
              onClick={() => {
                setOpen(true);
                setFabOpen(false);
              }}
              className="grid h-9 w-9 place-items-center rounded-full border border-edge/[0.08] bg-neutral-900/90 text-violet-300 shadow-mac backdrop-blur transition-colors hover:bg-neutral-800"
            >
              <Bot className="h-4 w-4" />
            </button>
          </Tooltip>
        </div>
        {/* 浮球：未聚焦收缩微旋（scale-90 -rotate-12），聚焦旋正放大（组 hover 驱动，
            子按钮也被算进聚焦区）；点击展开菜单，再点收纳。 */}
        <button
          type="button"
          onClick={() => {
            setFabOpen((value) => !value);
            if (open) setOpen(false);
            if (wallOpen) setWallOpen(false);
          }}
          className="grid h-11 w-11 scale-90 place-items-center -rotate-12 rounded-full border border-edge/[0.08] bg-neutral-900/90 text-neutral-300 shadow-mac backdrop-blur transition-all duration-300 ease-out group-hover:scale-100 group-hover:rotate-0 group-hover:text-neutral-100"
        >
          <Sparkles className={`h-5 w-5 transition-transform duration-300 ${fabOpen ? 'rotate-45' : ''}`} />
        </button>
      </span>
      {wallOpen && <DanmakuWallPanel onClose={() => setWallOpen(false)} />}
      {open &&
        createPortal(
          // 双锚（left/right）：zoom 下单锚定宽会左溢，双锚宽度自动求解永不出屏
          <div className="fixed bottom-20 left-4 right-4 z-[55] flex justify-end">
            {/* max-h-[70%] 不用 70dvh：根 zoom 下视口单位被二次放大（见 index.css #root 注） */}
            <div className="flex h-[520px] max-h-[70%] w-[380px] max-w-full flex-col overflow-hidden rounded-2xl border border-edge/[0.08] bg-neutral-900 shadow-mac">
            <header className="h-11 shrink-0 flex items-center gap-2 border-b border-edge/[0.06] px-4 frosted">
              <Bot className="h-4 w-4 text-violet-400" />
              <span className="text-sm font-semibold text-neutral-200">{t('ai.title')}</span>
              <Tooltip label={t('ai.clear')} side="top" className="ml-auto">
                <button
                  type="button"
                  onClick={() => setMessages([])}
                  className="rounded p-1 text-neutral-500 hover:bg-neutral-800 hover:text-neutral-200"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </Tooltip>
              <Tooltip label={t('ai.close')} side="top">
                <button
                  type="button"
                  onClick={() => setOpen(false)}
                  className="rounded p-1 text-neutral-500 hover:bg-neutral-800 hover:text-neutral-200"
                >
                  <X className="h-4 w-4" />
                </button>
              </Tooltip>
            </header>

            <div ref={listRef} className="min-h-0 flex-1 space-y-2 overflow-y-auto p-3">
              {messages.length === 0 && streaming === '' && (
                <div className="text-11 leading-relaxed text-neutral-500">
                  {t('ai.empty')}
                  <div className="mt-1 text-neutral-600">
                    {t('ai.intro')}
                    {status.docsFound ? '' : t('ai.docsMissing')}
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
          </div>,
          document.body,
        )}
    </>
  );
}
