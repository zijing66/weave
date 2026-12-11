import { useCallback, useEffect, useState } from 'react';
import { ChevronDown, ChevronRight, Copy, Link2, SquarePen, Trash2 } from 'lucide-react';
import { api, type ShareRow } from '@/lib/api';
import { useT } from '@/i18n/I18nProvider';
import { useSessionStatus } from './session-status-store';
import { useToast } from '@/components/Toast';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { Tooltip } from '@/components/ui/tooltip';
import { SkeletonRows } from '@/components/ui/skeleton';
import { FeedbackIcon } from '@/components/FeedbackIcon';
import { errorText, useActionFeedback } from '@/lib/action-feedback';
import { formatStamp } from '@/lib/hook-payload';

/**
 * 会话只读分享弹窗：创建（备注 + 密码明文只此一次展示）+ 本会话已有分享的
 * 管理（折叠条：链接复制 / 重命名 / 吊销）。新建的那条直接以**展开态**插进
 * 列表（复制区就在条里），不另起一块——否则新增后上方浮一块、下方又是列表，
 * 容易读成两条。
 */

/** 折叠条：一条分享。expanded = 展开复制区（新建的那条默认展开）。 */
function ShareItem({
  row,
  baseUrl,
  expanded,
  onToggle,
  onRenamed,
  onRevoke,
  copy,
}: {
  row: ShareRow & { password?: string };
  baseUrl: string;
  expanded: boolean;
  onToggle: () => void;
  onRenamed: (note: string) => void;
  onRevoke: () => void;
  copy: (text: string, key: string) => void;
}) {
  const t = useT();
  const fb = useActionFeedback();
  const [editing, setEditing] = useState(false);
  const [note, setNote] = useState(row.note ?? '');
  const link = `${baseUrl}/share/${row.id}`;
  const commit = (): void => {
    const next = note.trim().slice(0, 40);
    if (next && next !== (row.note ?? '')) onRenamed(next);
    else setNote(row.note ?? '');
    setEditing(false);
  };
  return (
    <div className="rounded border border-edge/[0.08] text-xs">
      {/* 折叠头：备注名（缺省「未命名」）+ 创建时刻 + 观看数 + 操作 */}
      <div className="flex items-center gap-1.5 px-2 py-1.5">
        <button type="button" onClick={onToggle} className="shrink-0 text-neutral-500 hover:text-neutral-200" aria-label={t('share.toggle')}>
          {expanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
        </button>
        {editing ? (
          <input
            value={note}
            autoFocus
            maxLength={40}
            onChange={(e) => setNote(e.target.value)}
            onBlur={commit}
            onKeyDown={(e) => e.key === 'Enter' && commit()}
            placeholder={t('share.notePlaceholder')}
            className="min-w-0 flex-1 rounded border border-neutral-700 bg-neutral-950 px-1.5 py-0.5 text-neutral-200 outline-none focus:border-neutral-500"
          />
        ) : (
          <Tooltip label={t('share.rename')} className="min-w-0 flex-1">
            <button
              type="button"
              onClick={() => setEditing(true)}
              className="block w-full truncate text-left text-neutral-200"
            >
              {row.note || <span className="text-neutral-500">{t('share.notePlaceholder')}</span>}
            </button>
          </Tooltip>
        )}
        <span className="shrink-0 text-10 text-neutral-600">{formatStamp(row.createdAt)}</span>
        {row.viewers > 0 && (
          <span className="shrink-0 rounded-full bg-sky-900/40 px-1.5 text-10 text-sky-300">
            {t('share.viewing', { n: row.viewers })}
          </span>
        )}
        <span className="ml-auto flex shrink-0 items-center gap-1">
          {!editing && (
            <button
              type="button"
              aria-label={t('share.rename')}
              onClick={() => setEditing(true)}
              className="text-neutral-500 hover:text-neutral-200"
            >
              <SquarePen className="h-3.5 w-3.5" />
            </button>
          )}
          <button
            type="button"
            aria-label={t('common.copy')}
            onClick={() => copy(link, `share-copy-${row.id}`)}
            className="text-neutral-400 hover:text-neutral-100"
          >
            <FeedbackIcon state={fb.stateOf(`share-copy-${row.id}`)} className="h-3.5 w-3.5" icon={<Copy className="h-3.5 w-3.5" />} />
          </button>
          <button type="button" aria-label={t('share.revoke')} onClick={onRevoke} className="text-neutral-400 hover:text-rose-300">
            <Trash2 className="h-3.5 w-3.5" />
          </button>
        </span>
      </div>
      {/* 展开区：链接 + （密码只在新建展开时有一次） */}
      {expanded && (
        <div className="space-y-1.5 border-t border-edge/[0.08] px-2 py-2">
          {row.password !== undefined && (
            <>
              <div className="flex items-center gap-2">
                <span className="shrink-0 text-neutral-400">{t('share.linkLabel')}</span>
                <code className="min-w-0 flex-1 truncate rounded bg-neutral-950 px-1.5 py-0.5 text-neutral-200">{link}</code>
                <button
                  type="button"
                  aria-label={t('common.copy')}
                  onClick={() => copy(link, 'share-link')}
                  className="text-neutral-400 hover:text-neutral-100"
                >
                  <FeedbackIcon state={fb.stateOf('share-link')} className="h-3.5 w-3.5" icon={<Copy className="h-3.5 w-3.5" />} />
                </button>
              </div>
              <div className="flex items-center gap-2">
                <span className="shrink-0 text-neutral-400">{t('share.passwordLabel')}</span>
                <code className="min-w-0 flex-1 truncate rounded bg-neutral-950 px-1.5 py-0.5 tracking-wider text-neutral-100">{row.password}</code>
                <button
                  type="button"
                  aria-label={t('common.copy')}
                  onClick={() => copy(row.password as string, 'share-pass')}
                  className="text-neutral-400 hover:text-neutral-100"
                >
                  <FeedbackIcon state={fb.stateOf('share-pass')} className="h-3.5 w-3.5" icon={<Copy className="h-3.5 w-3.5" />} />
                </button>
              </div>
              <button
                type="button"
                onClick={() =>
                  copy(
                    `${t('share.copyBothTitle', { title: row.note || row.title || t('share.dialogTitle') })}\n${t('share.linkLabel')}: ${link}\n${t('share.passwordLabel')}: ${row.password}`,
                    'share-all',
                  )
                }
                className="w-full rounded border border-emerald-500/40 bg-emerald-500/10 px-2 py-1.5 text-xs font-medium text-emerald-300 transition-colors hover:border-emerald-500/60 hover:bg-emerald-500/20"
              >
                <FeedbackIcon state={fb.stateOf('share-all')} className="mr-1 inline h-3 w-3" icon={<Copy className="inline h-3 w-3" />} />
                {t('share.copyBoth')}
              </button>
              <p className="text-10 text-neutral-500">{t('share.passwordOnce')}</p>
            </>
          )}
          {row.password === undefined && (
            <div className="flex items-center gap-2">
              <code className="min-w-0 flex-1 truncate rounded bg-neutral-950 px-1.5 py-0.5 text-neutral-200">{link}</code>
              <button
                type="button"
                aria-label={t('common.copy')}
                onClick={() => copy(link, 'share-link-open')}
                className="text-neutral-400 hover:text-neutral-100"
              >
                <FeedbackIcon state={fb.stateOf('share-link-open')} className="h-3.5 w-3.5" icon={<Copy className="h-3.5 w-3.5" />} />
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** 列表行类型：既有分享（无密码）与新建那条（带一次性密码）共用渲染。 */
type DialogShare = ShareRow & { password?: string };

/** 起始消息时间快选项（value = 相对小时数；'' = 创建时刻起（默认）；custom = 自定义日期）。 */
const FROM_OPTIONS: Array<{ value: string; label: string }> = [
  { value: 'now', label: 'share.fromNow' },
  { value: '1', label: '1h' },
  { value: '2', label: '2h' },
  { value: '4', label: '4h' },
  { value: '8', label: '8h' },
  { value: '24', label: '1d' },
  { value: 'custom', label: '⋯' },
];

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
  const [rows, setRows] = useState<DialogShare[] | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [noteDraft, setNoteDraft] = useState('');
  // 起始消息时间：默认「从创建分享时刻起」（不选也生效）；'' = 全部历史
  const [fromDraft, setFromDraft] = useState('now');
  const [customFrom, setCustomFrom] = useState('');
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
    // 起始时间：默认 now（创建时刻）；快选（相对小时）→ 现在减；custom → 转 ISO
    const fromAt =
      fromDraft === 'now'
        ? new Date().toISOString()
        : fromDraft === ''
          ? undefined
          : fromDraft === 'custom'
            ? customFrom
              ? new Date(customFrom).toISOString()
              : undefined
            : new Date(Date.now() - Number(fromDraft) * 3_600_000).toISOString();
    await fb.run(
      'share-create',
      async () => {
        const r = await api.createShare(sessionId, noteDraft.trim() || undefined, fromAt);
        setNoteDraft('');
        setExpandedId(r.shareId);
        setRows((prev) => [
          {
            id: r.shareId,
            sessionId,
            title: metaTitle ?? '',
            revoked: false,
            createdAt: r.createdAt,
            note: r.note,
            fromAt: fromAt ?? null,
            viewers: 0,
            password: r.password,
          },
          ...(prev ?? []),
        ]);
      },
      { fail: errorText },
    );
  }, [sessionId, noteDraft, fromDraft, customFrom, metaTitle, fb]);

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

  const rename = useCallback(
    async (id: string, note: string) => {
      await fb.run(
        `share-rename-${id}`,
        async () => {
          await api.renameShare(id, note);
          setRows((prev) => prev?.map((s) => (s.id === id ? { ...s, note } : s)) ?? prev);
        },
        { fail: errorText },
      );
    },
    [fb],
  );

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
      <div className="flex max-h-[85vh] w-full max-w-md flex-col rounded-2xl border border-edge/[0.08] bg-neutral-900 p-4 shadow-mac">
        <div className="mb-3 flex items-center justify-between">
          <h3 className="flex items-center gap-2 text-sm font-medium text-neutral-100">
            <Link2 className="h-4 w-4 text-sky-400" />
            {t('share.dialogTitle')}
          </h3>
          <button type="button" onClick={onClose} className="text-neutral-500 hover:text-neutral-200">
            ×
          </button>
        </div>

        {/* 创建行：备注输入（分享给谁的）+ 起始消息时间（可见历史下限）+ 创建；
            新条直接以展开态插进下面列表 */}
        <div className="mb-2 flex items-center gap-1.5">
          <input
            value={noteDraft}
            maxLength={40}
            onChange={(e) => setNoteDraft(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && void create()}
            placeholder={t('share.notePlaceholder')}
            className="min-w-0 flex-1 rounded border border-neutral-800 bg-neutral-950 px-2 py-1.5 text-xs text-neutral-200 placeholder:text-neutral-600 outline-none focus:border-neutral-600"
          />
          <select
            value={fromDraft}
            onChange={(e) => setFromDraft(e.target.value)}
            className="shrink-0 rounded border border-neutral-800 bg-neutral-950 px-1.5 py-1.5 text-xs text-neutral-300 outline-none focus:border-neutral-600"
            aria-label={t('share.fromAt')}
          >
            {FROM_OPTIONS.map((o) => (
              <option key={o.value} value={o.value}>
                {o.value === 'now' ? t('share.fromNow') : o.value === 'custom' ? '⋯' : o.label}
              </option>
            ))}
          </select>
        </div>
        {fromDraft === 'custom' && (
          <div className="mb-3">
            <input
              type="datetime-local"
              value={customFrom}
              onChange={(e) => setCustomFrom(e.target.value)}
              className="w-full rounded border border-neutral-800 bg-neutral-950 px-2 py-1.5 text-xs text-neutral-200 outline-none focus:border-neutral-600"
            />
          </div>
        )}
        <div className="mb-3 flex justify-end">
          <button
            type="button"
            disabled={fb.stateOf('share-create') === 'loading'}
            onClick={() => void create()}
            className="shrink-0 rounded border border-blue-500/40 bg-blue-500/10 px-3 py-1.5 text-xs text-blue-300 transition-colors hover:border-blue-500/60 hover:bg-blue-500/20 disabled:opacity-40"
          >
            <FeedbackIcon state={fb.stateOf('share-create')} className="mr-1 inline h-3 w-3" icon={null} />
            {t('share.create')}
          </button>
        </div>

        <div className="min-h-0 flex-1 space-y-2 overflow-y-auto">
          {rows === null ? (
            <SkeletonRows rows={2} />
          ) : rows.length === 0 ? (
            <p className="text-xs text-neutral-500">{t('share.empty')}</p>
          ) : (
            rows.map((s) => (
              <ShareItem
                key={s.id}
                row={s}
                baseUrl={baseUrl}
                expanded={expandedId === s.id}
                onToggle={() => setExpandedId((cur) => (cur === s.id ? null : s.id))}
                onRenamed={(note) => void rename(s.id, note)}
                onRevoke={() => setRevokeId(s.id)}
                copy={copy}
              />
            ))
          )}
        </div>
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
