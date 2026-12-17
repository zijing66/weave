import { useCallback, useEffect, useState } from 'react';
import { MessagesSquare, Send, X } from 'lucide-react';
import { api, type ShareDanmakuRow } from '@/lib/api';
import { registerInvalidator } from '@/lib/sse';
import { useT } from '@/i18n/I18nProvider';
import { Tooltip } from '@/components/ui/tooltip';
import { Overlay } from '@/components/ui/overlay';
import { errorText } from '@/lib/action-feedback';
import { formatTime } from '@/lib/hook-payload';
import { useToast } from '@/components/Toast';

/**
 * 主框弹幕面板（右下浮球展开组里的「弹幕记录」）：全部弹幕流（带来源标注与
 * 发送者）+ 发送框——**全局一条**：主人发的弹幕是单条全局消息，所有分享会话
 * 都看见同一条（不按会话各造一份）。
 * 刷新靠 invalidate('share.danmaku')（服务端内存广播账，不落库）。
 */
export function DanmakuWallPanel({ onClose }: { onClose: () => void }) {
  const t = useT();
  const { show } = useToast();
  const [rows, setRows] = useState<ShareDanmakuRow[]>([]);
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [nonce, setNonce] = useState(0);

  useEffect(() => registerInvalidator('share.danmaku', () => setNonce((n) => n + 1)), []);

  useEffect(() => {
    let stopped = false;
    void api.listDanmaku().then((r) => !stopped && setRows(r.danmaku)).catch(() => {});
    return () => {
      stopped = true;
    };
  }, [nonce]);

  const send = useCallback(async (): Promise<void> => {
    const body = text.trim();
    if (!body || sending) return;
    setSending(true);
    try {
      await api.sendDanmaku(body);
      setText('');
    } catch (e) {
      show('error', errorText(e));
    }
    setSending(false);
  }, [text, sending, show]);

  return (
    <Overlay
      open
      onClose={onClose}
      dismissible={false}
      backdrop={false}
      zIndex={55}
      containerClassName="bottom-16 left-4 right-4 z-[55] flex justify-end"
      className="contents"
    >
      <div className="flex h-[480px] max-h-[70%] w-[380px] max-w-full flex-col overflow-hidden rounded-2xl border border-edge/[0.08] bg-neutral-900 shadow-mac">
        <header className="flex h-11 shrink-0 items-center gap-2 border-b border-edge/[0.06] px-4 frosted">
          <MessagesSquare className="h-4 w-4 text-sky-400" />
          <span className="text-sm font-semibold text-neutral-200">{t('share.danmakuWall')}</span>
          <Tooltip label={t('ai.close')} side="top" className="ml-auto">
            <button
              type="button"
              onClick={onClose}
              className="rounded p-1 text-neutral-500 hover:bg-neutral-800 hover:text-neutral-200"
            >
              <X className="h-4 w-4" />
            </button>
          </Tooltip>
        </header>
        <div className="min-h-0 flex-1 space-y-1.5 overflow-y-auto p-3">
          {rows.length === 0 && <p className="py-4 text-center text-xs text-neutral-500">{t('share.danmakuEmpty')}</p>}
          {rows.map((d) => (
            <p key={d.seq} className="flex min-w-0 items-baseline gap-1.5 text-xs">
              <span className="shrink-0 text-10 text-neutral-600">{formatTime(d.at)}</span>
              {d.sessionTitle && (
                <span className="shrink-0 rounded bg-indigo-500/15 px-1 py-px text-10 font-medium text-indigo-300">{d.sessionTitle}</span>
              )}
              <span className="shrink-0 rounded bg-sky-500/15 px-1 py-px text-10 font-medium text-sky-300">{d.sender}</span>
              <span className="min-w-0 break-words text-neutral-200">{d.text}</span>
            </p>
          ))}
        </div>
        <div className="shrink-0 border-t border-edge/[0.06] p-2.5">
          <div className="flex items-center gap-1.5">
            <input
              value={text}
              maxLength={200}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && void send()}
              placeholder={t('share.danmakuPlaceholder')}
              className="min-w-0 flex-1 rounded border border-neutral-800 bg-neutral-950 px-2 py-1.5 text-xs text-neutral-200 placeholder:text-neutral-600 outline-none focus:border-neutral-600"
            />
            <button
              type="button"
              disabled={sending || !text.trim()}
              onClick={() => void send()}
              className="shrink-0 rounded bg-blue-600 p-1.5 text-white transition-colors hover:bg-blue-500 disabled:opacity-40"
              aria-label={t('share.danmakuSend')}
            >
              <Send className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      </div>
    </Overlay>
  );
}
