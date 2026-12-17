import { API_BASE } from '@/lib/api';
import { isImageUpload } from '@/components/tasks/attach';
import { useT } from '@/i18n/I18nProvider';
import { Tooltip } from '@/components/ui/tooltip';
import { NumberStepper } from '@/components/ui/number-stepper';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import {
  ChevronDown,
  ChevronRight,
  FileCode,
  Image as ImageIcon,
  Loader2,
  Paperclip,
  Trash2,
} from 'lucide-react';
import { fmtBytes, fmtTime } from './settings-model';
import type { useStorageCleanup } from './use-storage-cleanup';

export function StorageCleanupSection({ cleanup }: { cleanup: ReturnType<typeof useStorageCleanup> }) {
  const t = useT();
  const {
    overview,
    unref,
    vizStats,
    usage,
    sessionTitles,
    checked,
    setChecked,
    expanded,
    detail,
    detailChecked,
    setDetailChecked,
    olderDays,
    setOlderDays,
    cleaning,
    confirmClean,
    setConfirmClean,
    storageLoading,
    toggleExpand,
    selectOlderThan,
    runRemoveIds,
    runCleanupChecked,
    runCleanupUnref,
    runCleanupVisualizations,
    runCleanupSession,
  } = cleanup;
  return (
    <>
      {/* 这一段要等两枪统计回来；标题与说明常在，只有内容区盖蒙版 */}
      <div className="relative min-h-16">
        <div className="space-y-1.5" aria-hidden={storageLoading || undefined}>
          {overview !== null && unref !== null && (
            <>

        {/* 总览：大数字 + 图/文件占比条（微信存储页的形态） */}
        <div className="rounded-lg border border-edge/[0.08] bg-neutral-950/60 p-2.5">
          <div className="flex items-baseline gap-2">
            <span className="text-lg font-semibold text-neutral-100">{fmtBytes(overview.total.bytes)}</span>
            <span className="text-11 text-neutral-500">
              {t('settings.cleanTotalStat', { n: overview.total.count })}
            </span>
          </div>
          {overview.total.bytes > 0 && (
            <div className="mt-2 space-y-1">
              <div className="flex h-1.5 overflow-hidden rounded-full bg-neutral-800">
                <span
                  className="bg-sky-500/80"
                  style={{ width: `${Math.max(overview.images.bytes > 0 ? 2 : 0, (overview.images.bytes / overview.total.bytes) * 100)}%` }}
                />
                <span
                  className="bg-violet-500/80"
                  style={{ width: `${Math.max(overview.files.bytes > 0 ? 2 : 0, (overview.files.bytes / overview.total.bytes) * 100)}%` }}
                />
              </div>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-10 text-neutral-500">
                <span className="inline-flex items-center gap-1">
                  <ImageIcon className="h-3 w-3 text-sky-400" />
                  {t('settings.cleanImagesStat', { n: overview.images.count, size: fmtBytes(overview.images.bytes) })}
                </span>
                <span className="inline-flex items-center gap-1">
                  <Paperclip className="h-3 w-3 text-violet-400" />
                  {t('settings.cleanFilesStat', { n: overview.files.count, size: fmtBytes(overview.files.bytes) })}
                </span>
              </div>
            </div>
          )}
        </div>

        {/* 可安全清理：无引用件（历史气泡不受影响） */}
        <div className="flex items-center gap-2">
          <span className="text-11 text-neutral-400">
            {t('settings.cleanUnrefStat', { n: unref.count, size: fmtBytes(unref.bytes) })}
          </span>
          <span className="ml-auto flex items-center gap-2">
            {cleaning && cleaning.total > 1 && (
              <span className="text-11 text-blue-300">
                {t('settings.cleaningProgress', { done: cleaning.done, total: cleaning.total })}
              </span>
            )}
            {cleaning ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin text-blue-300" />
            ) : (
              <button
                type="button"
                disabled={unref.count === 0}
                onClick={() => setConfirmClean('unref')}
                className="rounded-lg bg-neutral-800 px-2.5 py-1 text-11 text-neutral-200 hover:bg-neutral-700 disabled:opacity-40"
              >
                {t('settings.cleanUnrefBtn')}
              </button>
            )}
          </span>
        </div>

        {/* 渲染块 fragment（模型产物，落 weave 数据目录）：与附件分开算、分开清 */}
        {vizStats !== null && (
          <div className="flex items-center gap-2">
            <span className="text-11 text-neutral-400">
              {t('settings.cleanVisualizationsStat', {
                n: vizStats.count,
                size: fmtBytes(vizStats.bytes),
              })}
            </span>
            <span className="ml-auto flex items-center gap-2">
              <span className="text-10 text-neutral-500">
                {t('settings.cleanVisualizationsUnrefStat', {
                  n: vizStats.unreferenced.count,
                  size: fmtBytes(vizStats.unreferenced.bytes),
                })}
              </span>
              <button
                type="button"
                disabled={vizStats.unreferenced.count === 0 || cleaning !== null}
                onClick={() => setConfirmClean('viz')}
                className="rounded-lg bg-neutral-800 px-2.5 py-1 text-11 text-neutral-200 hover:bg-neutral-700 disabled:opacity-40"
              >
                {t('settings.cleanUnrefBtn')}
              </button>
            </span>
          </div>
        )}

        {/* 按会话清理：多选 + 批量清；行可展开钻取单件 */}
        {usage.length > 0 && (
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <p className="text-11 text-neutral-500">{t('settings.cleanBySession')}</p>
              {checked.size > 0 && cleaning === null && (
                <button
                  type="button"
                  onClick={() => setConfirmClean('__batch__')}
                  className="ml-auto rounded-lg bg-red-500/15 px-2.5 py-1 text-11 text-red-300 hover:bg-red-500/25"
                >
                  {t('settings.cleanBatchBtn', { n: checked.size })}
                </button>
              )}
            </div>
            <ul className="max-h-56 space-y-1 overflow-y-auto pr-1">
              {usage.map((u) => {
                const isOpen = expanded === u.sessionId;
                return (
                  <li key={u.sessionId} className="rounded bg-neutral-950 border border-edge/[0.06]">
                    <div className="flex items-center gap-2 px-2 py-1">
                      <input
                        type="checkbox"
                        checked={checked.has(u.sessionId)}
                        onChange={(e) =>
                          setChecked((prev) => {
                            const next = new Set(prev);
                            if (e.target.checked) next.add(u.sessionId);
                            else next.delete(u.sessionId);
                            return next;
                          })
                        }
                        className="shrink-0 accent-blue-500"
                        aria-label={sessionTitles.get(u.sessionId) ?? u.sessionId.slice(0, 8)}
                      />
                      <Tooltip label={isOpen ? t('settings.cleanCollapse') : t('settings.cleanExpand')}>
                        <button
                          type="button"
                          onClick={() => toggleExpand(u.sessionId)}
                          className="shrink-0 rounded p-0.5 text-neutral-500 hover:text-neutral-200"
                        >
                          {isOpen ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
                        </button>
                      </Tooltip>
                      <span className="min-w-0 flex-1 truncate text-11 text-neutral-300">
                        {sessionTitles.get(u.sessionId) ?? u.sessionId.slice(0, 8)}
                      </span>
                      <span className="shrink-0 text-10 text-neutral-500">
                        {t('settings.cleanSessionStat', { n: u.count, size: fmtBytes(u.bytes) })}
                      </span>
                      {cleaning ? (
                        <Loader2 className="h-3 w-3 shrink-0 animate-spin text-blue-300" />
                      ) : (
                        <Tooltip label={t('settings.cleanSessionDamage')}>
                          <button
                            type="button"
                            onClick={() => setConfirmClean(u.sessionId)}
                            className="shrink-0 rounded p-1 text-neutral-500 hover:bg-edge/[0.08] hover:text-red-400"
                          >
                            <Trash2 className="h-3 w-3" />
                          </button>
                        </Tooltip>
                      )}
                    </div>
                    {isOpen && (
                      <div className="border-t border-edge/[0.06] px-2 py-1.5">
                        {detail === null ? (
                          <Loader2 className="h-3 w-3 animate-spin text-neutral-500" />
                        ) : detail.uploads.length === 0 ? (
                          <p className="text-10 text-neutral-600">{t('settings.cleanDetailEmpty')}</p>
                        ) : (
                          <div className="space-y-1">
                            <div className="flex items-center gap-2">
                              <label className="flex cursor-pointer items-center gap-1 text-10 text-neutral-400">
                                <input
                                  type="checkbox"
                                  checked={
                                    detail.uploads.length > 0 &&
                                    detail.uploads.every((a) => detailChecked.has(a.id))
                                  }
                                  onChange={(e) =>
                                    setDetailChecked(
                                      e.target.checked
                                        ? new Set(detail.uploads.map((a) => a.id))
                                        : new Set(),
                                    )
                                  }
                                  className="shrink-0 accent-blue-500"
                                />
                                {t('settings.cleanSelectAll')}
                              </label>
                              {[7, 30].map((d) => (
                                <button
                                  key={d}
                                  type="button"
                                  onClick={() => {
                                    setOlderDays(d);
                                    selectOlderThan(d);
                                  }}
                                  className="rounded border border-edge/[0.08] px-1.5 py-0.5 text-10 text-neutral-400 transition-colors hover:border-edge/[0.16] hover:text-neutral-200"
                                >
                                  {t('settings.cleanOlderThan', { n: d })}
                                </button>
                              ))}
                              <NumberStepper
                                value={olderDays}
                                min={1}
                                onChange={(v) => {
                                  setOlderDays(v);
                                  selectOlderThan(v);
                                }}
                                title={t('settings.cleanOlderCustom')}
                              />
                            </div>
                            <ul className="max-h-40 space-y-0.5 overflow-y-auto">
                              {detail.uploads.map((a) => (
                                <li key={a.id} className="flex items-center gap-1.5">
                                  <input
                                    type="checkbox"
                                    checked={detailChecked.has(a.id)}
                                    onChange={(e) =>
                                      setDetailChecked((prev) => {
                                        const next = new Set(prev);
                                        if (e.target.checked) next.add(a.id);
                                        else next.delete(a.id);
                                        return next;
                                      })
                                    }
                                    className="shrink-0 accent-blue-500"
                                  />
                                  {isImageUpload(a) ? (
                                    <img
                                      src={`${API_BASE}/images/${a.id}`}
                                      alt=""
                                      className="h-5 w-5 shrink-0 rounded object-cover"
                                      loading="lazy"
                                    />
                                  ) : (
                                    <FileCode className="h-3.5 w-3.5 shrink-0 text-neutral-500" />
                                  )}
                                  <span className="min-w-0 flex-1 truncate text-10 text-neutral-300">{a.name}</span>
                                  <span className="shrink-0 text-10 text-neutral-500">{fmtTime(a.createdAt)}</span>
                                  <span className="shrink-0 text-10 text-neutral-500">{fmtBytes(a.size ?? 0)}</span>
                                </li>
                              ))}
                            </ul>
                            {detailChecked.size > 0 && cleaning === null && (
                              <button
                                type="button"
                                onClick={() => void runRemoveIds([...detailChecked])}
                                className="rounded-lg bg-red-500/15 px-2 py-0.5 text-10 text-red-300 hover:bg-red-500/25"
                              >
                                {t('settings.cleanSelectedBtn', { n: detailChecked.size })}
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          </div>
        )}
            </>
          )}
        </div>
        {storageLoading ? (
          <div
            role="status"
            className="absolute inset-0 flex items-center justify-center rounded-lg bg-neutral-900/75 backdrop-blur-[1px]"
          >
            <Loader2 className="h-4 w-4 animate-spin text-blue-300" />
            <span className="sr-only">{t('common.loading')}</span>
          </div>
        ) : null}
      </div>

      {/* 清理确认：每项写清「清的是什么、损什么」（原生 confirm/alert 禁用）。 */}
      <ConfirmDialog
        open={confirmClean !== null}
        title={t('settings.cleanConfirmTitle')}
        message={
          confirmClean === 'viz'
            ? t('settings.cleanVisualizationsDamage', {
                n: vizStats?.unreferenced.count ?? 0,
                size: fmtBytes(vizStats?.unreferenced.bytes ?? 0),
              })
            : confirmClean === 'unref'
            ? t('settings.cleanUnrefDamage', { n: unref?.count ?? 0, size: fmtBytes(unref?.bytes ?? 0) })
            : confirmClean === '__batch__'
              ? t('settings.cleanBatchDamage', {
                  n: checked.size,
                  size: fmtBytes(
                    usage.filter((u) => checked.has(u.sessionId)).reduce((s, u) => s + u.bytes, 0),
                  ),
                })
              : t('settings.cleanSessionDamageMsg', {
                  name: sessionTitles.get(confirmClean ?? '') ?? (confirmClean ?? '').slice(0, 8),
                  n: usage.find((u) => u.sessionId === confirmClean)?.count ?? 0,
                  size: fmtBytes(usage.find((u) => u.sessionId === confirmClean)?.bytes ?? 0),
                })
        }
        confirmLabel={t('settings.cleanConfirmBtn')}
        onConfirm={() => {
          if (confirmClean === 'viz') void runCleanupVisualizations();
          else if (confirmClean === 'unref') void runCleanupUnref();
          else if (confirmClean === '__batch__') void runCleanupChecked();
          else if (confirmClean) void runCleanupSession(confirmClean);
        }}
        onClose={() => setConfirmClean(null)}
      />
    </>
  );
}
