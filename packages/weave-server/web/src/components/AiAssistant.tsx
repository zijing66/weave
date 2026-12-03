import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Bot, ClipboardList, MessagesSquare, Send, Sparkles, Square, Trash2, X } from 'lucide-react';
import { aiStatus, streamChat, type AiChatMessage, type AiStatus } from '@/lib/ai';
import { errorText } from '@/lib/action-feedback';
import { useToast } from '@/components/Toast';
import { registerInvalidator } from '@/lib/sse';
import { useBackPop } from '@/lib/back-pop';
import { useT } from '@/i18n/I18nProvider';
import { AssistantMarkdown } from '@/components/ui/assistant-markdown';
import { Tooltip } from '@/components/ui/tooltip';
import { DanmakuWallPanel } from '@/components/share/DanmakuWallPanel';
import { ClipboardTransferPanel } from '@/components/ClipboardTransferPanel';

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
  const [status, setStatus] = useState<AiStatus | null>(null);
  // fabOpen = 浮球展开组（AI 助手 / 弹幕记录 / 剪贴板传输三枚子按钮）；open = AI 面板本体
  const [fabOpen, setFabOpen] = useState(false);
  const [wallOpen, setWallOpen] = useState(false);
  const [clipOpen, setClipOpen] = useState(false);
  const [open, setOpen] = useState(false);
  const [messages, setMessages] = useState<AiChatMessage[]>([]);
  const [input, setInput] = useState('');
  const [streaming, setStreaming] = useState('');
  const [busy, setBusy] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const hostRef = useRef<HTMLSpanElement>(null);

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
  // 点外部收起（移动端没有 hover，onMouseLeave 永不触发——菜单点开就常开，
  // 展开组会压住页面底部的按钮）：pointerdown 在浮球组外即收；收起先行，
  // 该次 pointerdown 的 click 仍照常落到页面元素上。
  useEffect(() => {
    if (!fabOpen) return;
    const onPointerDown = (e: PointerEvent): void => {
      const host = hostRef.current;
      if (host && e.target instanceof Node && host.contains(e.target)) return;
      setFabOpen(false);
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    return () => window.removeEventListener('pointerdown', onPointerDown, true);
  }, [fabOpen]);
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

  return (
    <>
      {/* 定位挂在外层：Tooltip 的 wrapper 是参与文档流的 inline-flex，
          直接包 fixed 按钮会在 #root 尾部多出一个空行 box（页面多一条滚动条）。
          恒贴视口右下角（fixed right/bottom，无让位计算——根 zoom 自会缩放）。 */}
      <span
        ref={hostRef}
        className="group fixed bottom-2 right-2 z-50 flex flex-col items-center gap-1.5"
        onMouseLeave={() => setFabOpen(false)}
      >
        {/* 展开组**真收纳**：收起时容器高度归零（子按钮不再悬在原位挡页面底部的
            按钮），展开时从浮球后面长出来——外层 overflow-hidden 裁剪 + max-height
            过渡，子按钮贴浮球一侧（列尾）先露、逐枚滑出；透明度/位移同步过渡。
            移动端无 hover：开关只靠点浮球与点外部收起（onMouseLeave 只是桌面加成）。 */}
        <div
          className={`flex flex-col items-center gap-1.5 overflow-hidden transition-[max-height,opacity] duration-300 ease-out ${
            fabOpen ? 'max-h-32 opacity-100' : 'max-h-0 opacity-0'
          }`}
          aria-hidden={!fabOpen}
        >
          <Tooltip label={t('clipTransfer.title')} side="left">
            <button
              type="button"
              tabIndex={fabOpen ? 0 : -1}
              onClick={() => {
                setClipOpen(true);
                setFabOpen(false);
              }}
              className="grid h-7 w-7 place-items-center rounded-full border border-edge/[0.08] bg-neutral-900/90 text-emerald-300 transition-colors hover:bg-neutral-800"
            >
              <ClipboardList className="h-3.5 w-3.5" />
            </button>
          </Tooltip>
          <Tooltip label={t('share.danmakuWall')} side="left">
            <button
              type="button"
              tabIndex={fabOpen ? 0 : -1}
              onClick={() => {
                setWallOpen(true);
                setFabOpen(false);
              }}
              className="grid h-7 w-7 place-items-center rounded-full border border-edge/[0.08] bg-neutral-900/90 text-sky-300 transition-colors hover:bg-neutral-800"
            >
              <MessagesSquare className="h-3.5 w-3.5" />
            </button>
          </Tooltip>
          <Tooltip label={t('ai.title')} side="left">
            <button
              type="button"
              tabIndex={fabOpen ? 0 : -1}
              onClick={() => {
                setOpen(true);
                setFabOpen(false);
              }}
              className="grid h-7 w-7 place-items-center rounded-full border border-edge/[0.08] bg-neutral-900/90 text-violet-300 transition-colors hover:bg-neutral-800"
            >
              <Bot className="h-3.5 w-3.5" />
            </button>
          </Tooltip>
        </div>
        {/* 浮球：未聚焦收缩微旋（scale-90 -rotate-12），聚焦旋正放大（组 hover 驱动，
            子按钮也被算进聚焦区）；点击展开菜单，再点收纳。shrink-0 = 高度过渡时
            不被压缩（展开组 max-h 归零不牵连浮球自身）。 */}
        <button
          type="button"
          onClick={() => {
            setFabOpen((value) => !value);
            if (open) setOpen(false);
            if (wallOpen) setWallOpen(false);
            if (clipOpen) setClipOpen(false);
          }}
          className="grid h-8 w-8 shrink-0 scale-90 place-items-center -rotate-12 rounded-full border border-edge/[0.08] bg-neutral-900/90 text-neutral-300 shadow-mac-sm transition-all duration-300 ease-out group-hover:scale-100 group-hover:rotate-0 group-hover:text-neutral-100"
        >
          <Sparkles className={`h-4 w-4 transition-transform duration-300 ${fabOpen ? 'rotate-45' : ''}`} />
        </button>
      </span>
      {wallOpen && <DanmakuWallPanel onClose={() => setWallOpen(false)} />}
      {clipOpen && <ClipboardTransferPanel onClose={() => setClipOpen(false)} />}
      {open &&
        createPortal(
          // 双锚（left/right）：zoom 下单锚定宽会左溢，双锚宽度自动求解永不出屏
          <div className="fixed bottom-16 left-4 right-4 z-[55] flex justify-end">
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
