import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Bot, ClipboardList, History, MessagesSquare, Monitor, Plus, Send, Sparkles, Square, Trash2, X } from 'lucide-react';
import {
  aiStatus,
  createAiConversation,
  deleteAiConversation,
  getAiConversation,
  listAiConversations,
  streamChat,
  type AiChatMessage,
  type AiConversationMeta,
  type AiStatus,
} from '@/lib/ai';
import { errorText } from '@/lib/action-feedback';
import { useToast } from '@/components/Toast';
import { registerInvalidator } from '@/lib/sse';
import { useBackPop } from '@/lib/back-pop';
import { useT } from '@/i18n/I18nProvider';
import { AssistantMarkdown } from '@/components/ui/assistant-markdown';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { Tooltip } from '@/components/ui/tooltip';
import { DanmakuWallPanel } from '@/components/share/DanmakuWallPanel';
import { ClipboardTransferPanel } from '@/components/ClipboardTransferPanel';
import { openPreviewWall } from '@/components/preview-wall-store';
import { usePreviewTargets } from '@/lib/preview-targets-store';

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
  const { targets: previewTargets } = usePreviewTargets();
  const previewCount = previewTargets?.length ?? 0;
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
  // 会话保持：当前会话 id（服务端文件域，跨设备接续）；列表与删除确认。
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [conversations, setConversations] = useState<AiConversationMeta[]>([]);
  const [convMenuOpen, setConvMenuOpen] = useState(false);
  const [deleteConfirm, setDeleteConfirm] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const hostRef = useRef<HTMLSpanElement>(null);

  // 浮球位置：右下角缺省，拖动后 localStorage 记忆（right/bottom 像素，CSS px
  // 量纲——与 fixed 定位同尺，zoom 换算不掺和）。读入越界按缺省，视口变化 clamp。
  const [fabPos, setFabPos] = useState<{ right: number; bottom: number }>(() => {
    try {
      const v = JSON.parse(localStorage.getItem('weave:fab-pos') ?? '');
      if (
        Number.isFinite(v?.right) && v.right >= 0 && v.right <= 640 &&
        Number.isFinite(v?.bottom) && v.bottom >= 0 && v.bottom <= 640
      ) return { right: v.right, bottom: v.bottom };
    } catch { /* 缺省右下角 */ }
    return { right: 8, bottom: 8 };
  });
  const dragRef = useRef<{ startX: number; startY: number; origRight: number; origBottom: number; moved: boolean; pointerId: number } | null>(null);
  // pointerup 与其后到达的合成 click 之间 dragRef 已清空——moved 标志经它过桥
  const fabMovedClickRef = useRef(false);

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

  // 视口缩/转屏时把浮球 clamp 回屏内；位置记忆持久化。
  useEffect(() => {
    try {
      localStorage.setItem('weave:fab-pos', JSON.stringify(fabPos));
    } catch { /* 存不进去就只活这一局 */ }
  }, [fabPos]);
  useEffect(() => {
    const clamp = (): void => {
      setFabPos((p) => ({
        right: Math.min(p.right, Math.max(0, window.innerWidth - 48)),
        bottom: Math.min(p.bottom, Math.max(0, window.innerHeight - 48)),
      }));
    };
    window.addEventListener('resize', clamp);
    return () => window.removeEventListener('resize', clamp);
  }, []);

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
          位置可拖（右下角缺省，localStorage 记忆）——fixed right/bottom 动态值，
          CSS px 量纲，根 zoom 自会缩放。展开组方向随贴边自适应：贴顶时翻到下方。 */}
      <span
        ref={hostRef}
        className="group fixed z-50 flex touch-none select-none flex-col items-center gap-1.5"
        style={{ right: fabPos.right, bottom: fabPos.bottom }}
        onMouseLeave={() => setFabOpen(false)}
        onPointerDown={(e) => {
          if (dragRef.current) return;
          dragRef.current = {
            startX: e.clientX, startY: e.clientY,
            origRight: fabPos.right, origBottom: fabPos.bottom, moved: false,
            pointerId: e.pointerId,
          };
        }}
        onPointerMove={(e) => {
          const d = dragRef.current;
          if (!d) return;
          const dx = e.clientX - d.startX;
          const dy = e.clientY - d.startY;
          if (!d.moved && Math.hypot(dx, dy) < 5) return; // 阈值内算点击不算拖
          if (!d.moved) {
            // 过阈值才 capture：原地点击不劫持 hit-test，合成 click 仍落到浮球按钮
            d.moved = true;
            try { e.currentTarget.setPointerCapture(d.pointerId); } catch { /* 指针已走 */ }
          }
          // 位移→right/bottom（CSS px 量纲，clientX 即 CSS px）
          setFabPos({
            right: Math.min(Math.max(0, d.origRight - dx), Math.max(0, window.innerWidth - 48)),
            bottom: Math.min(Math.max(0, d.origBottom - dy), Math.max(0, window.innerHeight - 48)),
          });
        }}
        onPointerUp={(e) => {
          const d = dragRef.current;
          dragRef.current = null;
          try { e.currentTarget.releasePointerCapture(e.pointerId); } catch { /* 已释放 */ }
          if (d?.moved) {
            // 拖完收起展开组：位置变了，旧方向不合适；moved 标志过桥给合成 click
            fabMovedClickRef.current = true;
            setFabOpen(false);
            e.preventDefault();
          }
        }}
      >
        {/* 展开组**真收纳**：收起时容器高度归零（子按钮不再悬在原位挡页面底部的
            按钮），展开时从浮球后面长出来——外层 overflow-hidden 裁剪 + max-height
            过渡，子按钮贴浮球一侧（列尾）先露、逐枚滑出；透明度/位移同步过渡。
            移动端无 hover：开关只靠点浮球与点外部收起（onMouseLeave 只是桌面加成）。
            贴顶时 flex-col-reverse 翻转，子按钮改从浮球下方长出（不出屏顶）。 */}
        <div
          className={`flex flex-col items-center gap-1.5 overflow-hidden transition-[max-height,opacity] duration-300 ease-out ${
            fabOpen ? 'max-h-40 opacity-100' : 'max-h-0 opacity-0'
          } ${fabPos.bottom > window.innerHeight - 200 ? 'flex-col-reverse' : ''}`}
          aria-hidden={!fabOpen}
        >
          <span className="relative inline-flex">
            <Tooltip label={previewCount > 0 ? t('preview.openCount', { n: previewCount }) : t('preview.open')} side="left">
              <button
                type="button"
                aria-label={previewCount > 0 ? t('preview.openCount', { n: previewCount }) : t('preview.open')}
                tabIndex={fabOpen ? 0 : -1}
                onClick={() => {
                  openPreviewWall();
                  setFabOpen(false);
                }}
                className={`grid h-7 w-7 place-items-center rounded-full border border-edge/[0.08] bg-neutral-900/90 transition-colors hover:bg-neutral-800 ${
                  previewCount > 0 ? 'text-emerald-300' : 'text-amber-300'
                }`}
              >
                <Monitor className="h-3.5 w-3.5" />
              </button>
            </Tooltip>
            {previewCount > 0 && (
              <span className="pointer-events-none absolute -top-1 -right-1 rounded-full bg-emerald-900/80 px-1 text-9 leading-3 text-emerald-300">
                {previewCount}
              </span>
            )}
          </span>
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
            子按钮也被算进聚焦区）；点击展开菜单，再点收纳；按住可拖到任意角落
            （外层 pointer 拖动，位移 <5px 判为点击落到这里）。shrink-0 = 高度过渡时
            不被压缩（展开组 max-h 归零不牵连浮球自身）。 */}
        <button
          type="button"
          onClick={() => {
            if (fabMovedClickRef.current) {
              fabMovedClickRef.current = false;
              return; // 拖动收尾的合成 click 不当点击
            }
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
                  onClick={() => setOpen(false)}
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
