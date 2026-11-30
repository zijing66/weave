import { useCallback, useEffect, useState } from 'react';
import { MessagesSquare } from 'lucide-react';
import { api, type ShareDanmakuRow } from '@/lib/api';
import { registerInvalidator } from '@/lib/sse';
import { useT } from '@/i18n/I18nProvider';

/**
 * 全局弹幕墙（首页仪表盘旁）：全部分享会话的访客弹幕，新→旧滚动列表。
 * 访客发弹幕 → 服务端 invalidate('share.danmaku') → 这里重拉。
 */
export function DanmakuWall() {
  const t = useT();
  const [rows, setRows] = useState<ShareDanmakuRow[] | null>(null);
  const [nonce, setNonce] = useState(0);

  useEffect(() => registerInvalidator('share.danmaku', () => setNonce((n) => n + 1)), []);

  useEffect(() => {
    let stopped = false;
    void api
      .listDanmaku()
      .then((r) => {
        if (!stopped) setRows(r.danmaku);
      })
      .catch(() => {});
    return () => {
      stopped = true;
    };
  }, [nonce]);

  const fmt = useCallback((iso: string) => iso.slice(11, 16), []);

  return (
    <div className="rounded-xl border border-edge/[0.08] bg-neutral-900/60 p-3">
      <div className="mb-2 flex items-center gap-2 text-xs font-medium text-neutral-300">
        <MessagesSquare className="h-3.5 w-3.5 text-sky-400" />
        {t('share.danmakuWall')}
        {rows && rows.length > 0 && <span className="text-10 text-neutral-600">{rows.length}</span>}
      </div>
      {rows === null ? (
        <p className="py-2 text-xs text-neutral-600">…</p>
      ) : rows.length === 0 ? (
        <p className="py-2 text-xs text-neutral-600">—</p>
      ) : (
        <div className="flex max-h-40 flex-col gap-1 overflow-y-auto">
          {rows.map((d) => (
            <p key={d.id} className="flex min-w-0 items-baseline gap-1.5 text-xs">
              <span className="shrink-0 text-10 text-neutral-600">{fmt(d.createdAt)}</span>
              <span className="shrink-0 rounded bg-sky-500/15 px-1 py-px text-10 font-medium text-sky-300">{d.sender}</span>
              <span className="min-w-0 truncate text-neutral-300">{d.text}</span>
              <span className="ml-auto shrink-0 text-10 text-neutral-600">{d.sessionTitle}</span>
            </p>
          ))}
        </div>
      )}
    </div>
  );
}
