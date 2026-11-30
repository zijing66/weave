import { useCallback, useEffect, useState } from 'react';
import { Copy, Link2, Trash2 } from 'lucide-react';
import { api, type ShareRow } from '@/lib/api';
import { useT } from '@/i18n/I18nProvider';
import { useSessionStatus } from './session-status-store';
import { useToast } from '@/components/Toast';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { FeedbackIcon } from '@/components/FeedbackIcon';
import { errorText, useActionFeedback } from '@/lib/action-feedback';

/**
 * 会话只读分享弹窗：创建（密码明文只此一次展示）+ 本会话已有分享的管理
 * （链接复制 / 吊销）。链接取设置里登记的第一个局域网地址；取不到就给相对
 * 路径（同机打开）。
 */

export function ShareDialog({
  sessionId,
  onClose,
}: {
  sessionId: string;
  onClose: () => void;
}) {
  const t = useT();
  const { show } = useToast();
  const fb = useActionFeedback();
  const [rows, setRows] = useState<ShareRow[] | null>(null);
  const [created, setCreated] = useState<{ shareId: string; password: string } | null>(null);
  const [revokeId, setRevokeId] = useState<string | null>(null);
  const [baseUrl, setBaseUrl] = useState('');
  /** 会话名（复制文本的标题行；会话列表没就绪 = null 回落面板名）。 */
  const { sessions } = useSessionStatus();
  const metaTitle = sessions?.find((s) => s.sessionId === sessionId)?.title ?? null;

  useEffect(() => {
    void api
      .listShares()
      .then((r) => setRows(r.shares.filter((s) => s.sessionId === sessionId && !s.revoked)))
      .catch((e: unknown) => show('error', errorText(e)));
    void api
      .getDaemonSettings()
      .then((s) => setBaseUrl(s.urls?.find((u) => u.scope === 'lan')?.url ?? s.urls?.[0]?.url ?? ''))
      .catch(() => {});
  }, [sessionId, show]);

  const create = useCallback(async () => {
    await fb.run(
      'share-create',
      async () => {
        const r = await api.createShare(sessionId);
        setCreated({ shareId: r.shareId, password: r.password });
        setRows((prev) =>
          prev === null
            ? prev
            : [
                {
                  id: r.shareId,
                  sessionId,
                  title: '',
                  revoked: false,
                  createdAt: r.createdAt,
                  viewers: 0,
                },
                ...prev,
              ],
        );
      },
      { fail: errorText },
    );
  }, [sessionId, fb]);

  const revoke = useCallback(async () => {
    if (!revokeId) return;
    const id = revokeId;
    await fb.run(
      `share-revoke-${id}`,
      async () => {
        await api.revokeShare(id);
        setRows((prev) => prev?.filter((s) => s.id !== id) ?? prev);
      },
      { fail: errorText },
    );
    setRevokeId(null);
  }, [revokeId, fb]);

  const linkOf = (id: string): string => `${baseUrl}/share/${id}`;

  const copy = useCallback(
    (text: string, key: string) => {
      void fb.run(key, async () => {
        await navigator.clipboard.writeText(text);
      }, { fail: () => t('common.copyFailed') });
    },
    [fb, t],
  );

  return (
    // 遮罩只认「点到自己」才关（portal 里的 ConfirmDialog 点击会沿 React 树冒泡
    // 到这——stopPropagation 拦不住 portal 事件，整窗被误关、吊销动作被吞）。
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-full max-w-md rounded-2xl border border-edge/[0.08] bg-neutral-900 p-4 shadow-mac">
        <div className="mb-3 flex items-center justify-between">
          <h3 className="flex items-center gap-2 text-sm font-medium text-neutral-100">
            <Link2 className="h-4 w-4 text-sky-400" />
            {t('share.dialogTitle')}
          </h3>
          <button type="button" onClick={onClose} className="text-neutral-500 hover:text-neutral-200">
            ×
          </button>
        </div>

        {created && (
          <div className="mb-3 space-y-2 rounded-lg border border-emerald-500/30 bg-emerald-900/20 p-3 text-xs">
            <button
              type="button"
              onClick={() =>
                copy(
                  `${t('share.copyBothTitle', { title: metaTitle ?? t('share.dialogTitle') })}\n${t('share.linkLabel')}: ${linkOf(created.shareId)}\n${t('share.passwordLabel')}: ${created.password}`,
                  'share-all',
                )
              }
              className="w-full rounded border border-emerald-500/40 bg-emerald-500/10 px-2 py-1.5 text-xs font-medium text-emerald-300 transition-colors hover:border-emerald-500/60 hover:bg-emerald-500/20"
            >
              <FeedbackIcon
                state={fb.stateOf('share-all')}
                className="mr-1 inline h-3 w-3"
                icon={<Copy className="inline h-3 w-3" />}
              />
              {t('share.copyBoth')}
            </button>
            <div className="flex items-center gap-2">
              <span className="shrink-0 text-neutral-400">{t('share.linkLabel')}</span>
              <code className="min-w-0 flex-1 truncate rounded bg-neutral-950 px-1.5 py-0.5 text-neutral-200">
                {linkOf(created.shareId)}
              </code>
              <button
                type="button"
                aria-label={t('common.copy')}
                onClick={() => copy(linkOf(created.shareId), 'share-link')}
                className="text-neutral-400 hover:text-neutral-100"
              >
                <FeedbackIcon state={fb.stateOf('share-link')} className="h-3.5 w-3.5" icon={<Copy className="h-3.5 w-3.5" />} />
              </button>
            </div>
            <div className="flex items-center gap-2">
              <span className="shrink-0 text-neutral-400">{t('share.passwordLabel')}</span>
              <code className="min-w-0 flex-1 truncate rounded bg-neutral-950 px-1.5 py-0.5 tracking-wider text-neutral-100">
                {created.password}
              </code>
              <button
                type="button"
                aria-label={t('common.copy')}
                onClick={() => copy(created.password, 'share-pass')}
                className="text-neutral-400 hover:text-neutral-100"
              >
                <FeedbackIcon state={fb.stateOf('share-pass')} className="h-3.5 w-3.5" icon={<Copy className="h-3.5 w-3.5" />} />
              </button>
            </div>
            <p className="text-10 text-neutral-500">{t('share.passwordOnce')}</p>
          </div>
        )}

        <div className="space-y-2">
          {rows === null ? (
            <p className="text-xs text-neutral-500">…</p>
          ) : rows.length === 0 ? (
            <p className="text-xs text-neutral-500">{t('share.empty')}</p>
          ) : (
            rows.map((s) => (
              <div key={s.id} className="flex items-center gap-2 rounded border border-edge/[0.08] px-2 py-1.5 text-xs">
                <code className="min-w-0 flex-1 truncate text-neutral-300">{linkOf(s.id)}</code>
                {s.viewers > 0 && (
                  <span className="shrink-0 rounded-full bg-sky-900/40 px-1.5 text-10 text-sky-300">
                    {t('share.viewing', { n: s.viewers })}
                  </span>
                )}
                <button
                  type="button"
                  aria-label={t('common.copy')}
                  onClick={() => copy(linkOf(s.id), `share-copy-${s.id}`)}
                  className="text-neutral-400 hover:text-neutral-100"
                >
                  <FeedbackIcon state={fb.stateOf(`share-copy-${s.id}`)} className="h-3.5 w-3.5" icon={<Copy className="h-3.5 w-3.5" />} />
                </button>
                <button
                  type="button"
                  aria-label={t('share.revoke')}
                  onClick={() => setRevokeId(s.id)}
                  className="text-neutral-400 hover:text-rose-300"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            ))
          )}
        </div>

        <button
          type="button"
          disabled={fb.stateOf('share-create') === 'loading'}
          onClick={() => void create()}
          className="mt-3 w-full rounded border border-blue-500/40 bg-blue-500/10 px-3 py-1.5 text-xs text-blue-300 transition-colors hover:border-blue-500/60 hover:bg-blue-500/20 disabled:opacity-40"
        >
          {t('share.create')}
        </button>
      </div>

      {revokeId && (
        <ConfirmDialog
          open
          title={t('share.revokeTitle')}
          message={t('share.revokeMessage')}
          confirmLabel={t('share.revoke')}
          onConfirm={() => void revoke()}
          onClose={() => setRevokeId(null)}
        />
      )}
    </div>
  );
}
